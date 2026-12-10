import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { EngineEvent, LensFinding } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTaskDetail, listEvents, updateTask } from "../src/db/tasks.ts";
import { insertLensRound, listLensRounds } from "../src/db/lens-rounds.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { createLensRunner, lensPrompt, lensReturnSection, withLensSummary } from "../src/core/lenses.ts";
import {
  changedNear,
  deltaHunks,
  guardFindings,
  knownLimits,
  limitRefs,
  mapLine,
  outOfScope,
  applyBoundaries,
  refMatches,
} from "../src/core/lens-memory.ts";
import type { DeltaHunks, EarlierFinding } from "../src/core/lens-memory.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import type { JevClient } from "../src/routing/jev.ts";
import { git, gitOk } from "../src/git/exec.ts";
import { ensureTaskWorktree } from "../src/git/worktree.ts";

// Память линз между кругами (журнал помех № 8): повторный круг знает прежние замечания и что изменилось с прошлого,
// замечания на уже просмотренном коде и объяснённые в «Известных пределах» задачу не возвращают.

const F = (lens: LensFinding["lens"], p: string, line: number, severity: LensFinding["severity"], text = "замечание"): LensFinding => ({
  lens,
  path: p,
  line,
  severity,
  text,
});

// ---------- чистые функции ----------

const PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -2 +2 @@", // строка 2 заменена
  "-old",
  "+new",
  "@@ -5,0 +6,2 @@", // после старой 5 вставлены две строки
  "+x",
  "+y",
  "@@ -9,2 +10,0 @@", // старые 9–10 удалены (новые строки 10 и 11 — по краям)
  "-a",
  "-b",
  "diff --git a/gone.ts b/gone.ts",
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-z",
].join("\n");

test("deltaHunks и mapLine: замена, вставка и удаление сдвигают прежние строки; изменённая строка — null", () => {
  const d = deltaHunks(PATCH);
  assert.deepEqual([...d.keys()], ["a.ts"], "удалённый файл не попадает");
  const h = d.get("a.ts");
  assert.deepEqual(h, [
    [2, 1, 2, 1],
    [5, 0, 6, 2],
    [9, 2, 10, 0],
  ]);
  assert.equal(mapLine(h, 1), 1);
  assert.equal(mapLine(h, 2), null, "строку меняли");
  assert.equal(mapLine(h, 5), 5, "вставка после 5 её не двигает");
  assert.equal(mapLine(h, 6), 8, "за вставкой +2");
  assert.equal(mapLine(h, 9), null, "удалена");
  assert.equal(mapLine(h, 11), 11, "за удалением −2: 11 + 2 − 2");
  assert.equal(mapLine(undefined, 7), 7, "файл не менялся");
});

test("changedNear: изменённые строки и NEAR_LINES вокруг; удаление — между строками", () => {
  const d = deltaHunks(PATCH);
  assert.ok(changedNear(d, "a.ts", 2));
  assert.ok(changedNear(d, "a.ts", 7));
  assert.ok(changedNear(d, "a.ts", 10), "рядом с местом удаления");
  assert.ok(changedNear(d, "a.ts", 14), "11 + 3");
  assert.ok(!changedNear(d, "a.ts", 15));
  assert.ok(!changedNear(d, "b.ts", 2), "файл не менялся");
});

test("knownLimits: раздел до следующего заголовка, без комментариев; нет или пуст — null; ссылки путь:строка", () => {
  const body = [
    "## Цель",
    "сделать",
    "## Известные пределы",
    "<!-- что сознательно не исправлено -->",
    "- app/server/src/a.ts:12 — вне цели задачи",
    "- b.ts:40–44 — ложная тревога: значение проверено выше",
    "## Итог",
    "готово",
  ].join("\n");
  const text = knownLimits(body);
  assert.equal(text, "- app/server/src/a.ts:12 — вне цели задачи\n- b.ts:40–44 — ложная тревога: значение проверено выше");
  assert.equal(knownLimits("## Цель\nx\n## Известные пределы\n<!-- пусто -->\n## Итог\n"), null);
  assert.equal(knownLimits("## Цель\nx"), null);
  const refs = limitRefs(text!);
  assert.deepEqual(refs, [
    { path: "app/server/src/a.ts", line: 12 },
    { path: "b.ts", line: 40 },
  ]);
  assert.ok(refMatches(refs[0]!, { path: "app/server/src/a.ts", line: 14 }));
  assert.ok(!refMatches(refs[0]!, { path: "app/server/src/a.ts", line: 16 }));
  assert.ok(refMatches(refs[1]!, { path: "app/web/b.ts", line: 43 }), "конец пути");
  assert.ok(!refMatches(refs[1]!, { path: "app/web/xb.ts", line: 40 }), "не просто суффикс имени");
});

test("guardFindings: правило повторного круга", () => {
  const delta = new Map<string, DeltaHunks>([["errors", deltaHunks(PATCH)]]) as Map<LensFinding["lens"], DeltaHunks>;
  const earlier: EarlierFinding[] = [
    { finding: F("errors", "a.ts", 20, "major", "не исправлено"), line: 20, limit: false },
    { finding: F("errors", "a.ts", 30, "major", "объяснено"), line: 31, limit: true },
    { finding: F("errors", "a.ts", 40, "major", "строку меняли"), line: null, limit: false },
    { finding: F("errors", "a.ts", 50, "minor", "мелочь"), line: 50, limit: false },
  ];
  const input = [
    F("errors", "a.ts", 2, "major", "на правке"),
    F("errors", "a.ts", 21, "major", "повтор неисправленного"),
    F("errors", "a.ts", 31, "major", "повтор объяснённого"),
    F("errors", "a.ts", 40, "major", "новое на старом коде"),
    F("errors", "a.ts", 50, "major", "прежняя мелочь стала major"),
    F("errors", "a.ts", 60, "critical", "critical не понижается"),
    F("errors", "a.ts", 70, "minor", "minor как есть"),
    F("security", "a.ts", 80, "major", "у линзы нет прошлого круга"),
  ];
  const g = guardFindings(input, { delta, earlier });
  assert.deepEqual(
    g.findings.map((f) => `${f.text}: ${f.severity}`),
    [
      "на правке: major",
      "повтор неисправленного: major",
      "повтор объяснённого: minor",
      "новое на старом коде: minor",
      "прежняя мелочь стала major: minor",
      "critical не понижается: critical",
      "minor как есть: minor",
      "у линзы нет прошлого круга: major",
    ],
  );
  assert.deepEqual(g.seen.map((f) => f.text), ["новое на старом коде", "прежняя мелочь стала major"]);
  assert.deepEqual(g.limited.map((f) => [f.text, f.severity]), [["повтор объяснённого", "major"]], "в списке — как было");
  // одно и то же место: объяснено одно из двух прежних замечаний — не объяснено целиком, остаётся
  const both = guardFindings([F("errors", "a.ts", 31, "major")], {
    delta,
    earlier: [...earlier, { finding: F("errors", "a.ts", 30, "major"), line: 31, limit: false }],
  });
  assert.equal(both.findings[0]!.severity, "major");
});

test("lensPrompt: первый круг — без памяти; повторный — коммит, git diff с него, прежние замечания и пределы", () => {
  const base = { lens: "errors" as const, taskId: "SPR-1-X", taskFile: "/f.md", cwd: "/wt", mainBranch: "main" };
  const first = lensPrompt(base);
  assert.doesNotMatch(first, /круг|Известные пределы/);
  const head = "a".repeat(40);
  const p = lensPrompt({
    ...base,
    memory: { round: 2, head, earlier: [F("errors", "a.ts", 5, "major", "нет проверки null")] },
    limits: "- a.ts:9 — вне цели",
  });
  assert.match(p, /Это 2-й круг линз по задаче\. Прошлый круг смотрел коммит aaaaaaaaaaaa\. Предмет проверки — только дифф от него: git diff a{40}\.\.task\/SPR-1-X/);
  assert.match(p, /новые находки пиши только на строках, изменённых с прошлого круга/);
  assert.ok(p.includes("- a.ts:5 — [errors, major] нет проверки null"));
  assert.match(p, /Не исправленное и не объяснённое — повтори той же строкой/);
  assert.ok(p.includes("Раздел «Известные пределы» файла задачи"));
  assert.ok(p.includes("- a.ts:9 — вне цели"));
  // ответ — по-прежнему последней строкой
  assert.match(p, /Находок нет — ответь \[\]\.$/);
  const empty = lensPrompt({ ...base, memory: { round: 3, head, earlier: [] } });
  assert.match(empty, /Прошлый круг замечаний этой линзы не дал\./);
  const long = lensPrompt({ ...base, limits: "я".repeat(5000) });
  assert.ok(long.includes(`${"я".repeat(3000)}…`) && !long.includes("я".repeat(3001)));
});

test("раздел возврата линзами учит записывать непринятое в «Известные пределы»", () => {
  const s = lensReturnSection(1, [F("errors", "a.ts", 5, "major")]);
  assert.match(s, /запиши в раздел «## Известные пределы» файла задачи строкой «- путь:строка — почему»/);
});

test("lens_rounds: запись и чтение по порядку; битые записи пропускаются", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/lens-rounds-demo" }), "2026-12-06 10:00").id;
  insertLensRound(db, { project_id: pid, task_id: "T-1", head: "h1", lenses: ["errors"], findings: [F("errors", "a.ts", 1, "major")], created: "2026-12-06 10:00:00" });
  insertLensRound(db, { project_id: pid, task_id: "T-1", head: "h2", lenses: ["errors", "tests"], findings: [], created: "2026-12-06 10:05:00" });
  insertLensRound(db, { project_id: pid, task_id: "T-2", head: "x", lenses: [], findings: [], created: "2026-12-06 10:06:00" });
  db.prepare("INSERT INTO lens_rounds (project_id, task_id, head, lenses, findings, created) VALUES (?, 'T-1', 'h3', ?, ?, 'c')").run(
    pid,
    '["errors","nope"]',
    '[{"lens":"errors","path":"a.ts","line":0,"severity":"major","text":"x"}, {"lens":"tests","path":"b.ts","line":2,"severity":"minor","text":"y"}]',
  );
  db.prepare("INSERT INTO lens_rounds (project_id, task_id, head, lenses, findings, created) VALUES (?, 'T-1', 'h4', 'не json', '{}', 'c')").run(pid);
  const r = listLensRounds(db, pid, "T-1");
  assert.deepEqual(r.map((x) => x.head), ["h1", "h2", "h3", "h4"]);
  assert.deepEqual(r[0]!.findings, [F("errors", "a.ts", 1, "major")]);
  assert.deepEqual(r[2]!.lenses, ["errors"]);
  assert.deepEqual(r[2]!.findings, [F("tests", "b.ts", 2, "minor", "y")]);
  assert.deepEqual([r[3]!.lenses, r[3]!.findings], [[], []]);
  assert.deepEqual(listLensRounds(db, pid, "T-3"), []);
});

// ---------- раннер: два круга на настоящем git ----------

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0,
  model: "fake-cheap",
};

type Answer = (lens: string, round: number) => unknown[];

/** Движок линз: записывает задания и отвечает находками answer(линза, круг). */
function lensAdapter(answer: Answer) {
  const jobs: EngineJob[] = [];
  const rounds = new Map<string, number>();
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      jobs.push(job);
      const lens = job.agent.replace(/^lens-/, "");
      const n = (rounds.get(lens) ?? 0) + 1;
      rounds.set(lens, n);
      yield { type: "text", text: JSON.stringify(answer(lens, n)) };
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs };
}

const lines = (n: number, mark: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => mark[i + 1] ?? `строка ${i + 1}`).join("\n") + "\n";

async function twoRounds(
  t: { after: (fn: () => void) => void },
  answer: Answer,
  limits: string | null,
  jev?: JevClient,
  pre: { outside?: string; staleRound?: boolean } = {},
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-lens-memory-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  await gitOk(repo, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repo, "README"), "x\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-12-06 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const eng = lensAdapter(answer);
  const lenses = createLensRunner({ db, board, bus, engines: { fake: eng.adapter }, jev });
  const ID = "SPR-1-A-MEMORY";
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: ["a.ts"], complexity: "hard", strict_security: true }));
  const wt = await ensureTaskWorktree(repo, ID);
  const commit = async (text: string, msg: string) => {
    fs.writeFileSync(path.join(wt.path, "a.ts"), text);
    await gitOk(wt.path, ["add", "-A"]);
    await gitOk(wt.path, ["commit", "-q", "-m", msg]);
    return (await git(wt.path, ["rev-parse", "HEAD"])).stdout.trim();
  };
  const run = async () => {
    const r = await lenses.run(pid, ID, { engine: "fake", signal: new AbortController().signal });
    assert.equal(r.stopped, false);
  };

  // круг 1: 20 строк; errors — major на строке 2, tests — major на строке 15
  const first = await commit(lines(20), "работа");
  const firstBody = pre.outside ? `${getTaskDetail(db, pid, ID)!.body}\n\n## Вне задачи\n${pre.outside}` : getTaskDetail(db, pid, ID)!.body;
  updateTask(db, pid, ID, { status: "done", lenses_pending: true, body: firstBody });
  if (pre.staleRound) {
    insertLensRound(db, { project_id: pid, task_id: ID, head: "d".repeat(40), lenses: ["security"], findings: [], created: "2026-12-10 10:00:00" });
  }
  await run();
  const afterFirst = getTaskDetail(db, pid, ID)!;
  // исполнитель правит строку 2, раздел пределов — в теле задачи
  const second = await commit(lines(20, { 2: "исправлено" }), "исправление");
  const body = limits ? `${afterFirst.body}\n\n## Известные пределы\n${limits}` : afterFirst.body;
  updateTask(db, pid, ID, { status: "done", lenses_pending: true, body });
  await run();
  return { db, pid, ID, jobs: eng.jobs, first, second, afterFirst, task: getTaskDetail(db, pid, ID)!, events: listEvents(db, pid, ID) };
}

const ROUND1: Answer = (lens, round) =>
  round > 1
    ? []
    : lens === "security"
      ? [F("security", "a.ts", 2, "major", "нет проверки"), F("security", "a.ts", 15, "major", "ветка без теста")]
      : [];

test("повторный круг: новое на старом коде и объяснённый повтор — minor, задача идёт дальше; задания помнят прошлый круг", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) =>
      round === 1
        ? ROUND1(lens, round)
        : lens === "security"
          ? [F("security", "a.ts", 10, "major", "новая находка на старом коде"), F("security", "a.ts", 15, "major", "ветка без теста")]
          : [],
    "- a.ts:15 — тест этой ветки вне цели задачи",
  );
  assert.equal(s.afterFirst.status, "new", "первый круг вернул задачу");
  assert.equal(s.afterFirst.returns, 1);
  assert.equal(s.task.status, "done", "второй круг не вернул");
  assert.equal(s.task.returns, 1);
  assert.equal(s.task.lenses_pending, undefined);
  assert.deepEqual(
    s.task.findings?.map((f) => `${f.lens} ${f.line} ${f.severity}`),
    ["security 10 minor", "security 15 minor"],
  );
  assert.equal(s.events.filter((e) => e.kind === "reject").length, 1);
  const notes = s.events.filter((e) => e.who === "lenses").map((e) => e.text);
  assert.ok(
    notes.includes(
      "повторный круг: замечания на строках, которые прошлый круг уже видел, понижены до minor — 1\n- a.ts:10 — [security, major] новая находка на старом коде",
    ),
    notes.join("\n---\n"),
  );
  assert.ok(
    notes.some((n) => n.startsWith("замечания о границах задачи («Известные пределы», «Вне задачи») не возвращают её — понижены до minor: 1\nИзвестные пределы: - a.ts:15 — [security, major] ветка без теста")),
    notes.join("\n---\n"),
  );
  assert.ok(notes.some((n) => n.startsWith("линзы: только мелкие замечания (2)")));

  // круги записаны: коммит и ответившие линзы
  const rounds = listLensRounds(s.db, s.pid, s.ID);
  assert.deepEqual(rounds.map((r) => r.head), [s.first, s.second]);
  assert.deepEqual(rounds[0]!.lenses.sort(), ["security"]);
  assert.deepEqual(rounds[0]!.findings.map((f) => `${f.lens} ${f.severity}`), ["security major", "security major"]);

  // задания: первый круг — без памяти, второй — с коммитом первого и прежними замечаниями своей линзы
  const prompts = (agent: string) => s.jobs.filter((j) => j.agent === agent).map((j) => j.prompt);
  const [e1, e2] = prompts("lens-security");
  assert.doesNotMatch(e1!, /круг линз/);
  assert.ok(e2!.includes(`Это 2-й круг линз по задаче. Прошлый круг смотрел коммит ${s.first.slice(0, 12)}`));
  assert.ok(e2!.includes(`git diff ${s.first}..task/${s.ID}`));
  assert.ok(e2!.includes("- a.ts:2 — [security, major] нет проверки"));
  assert.ok(e2!.includes("- a.ts:15 — тест этой ветки вне цели задачи"));
});

test("повторный круг: замечание на правке и неисправленный повтор без объяснения возвращают задачу", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) =>
      round === 1
        ? ROUND1(lens, round)
        : lens === "security"
          ? [F("security", "a.ts", 2, "major", "правка снова без проверки"), F("security", "a.ts", 16, "major", "ветка без теста")]
          : [],
    null,
  );
  assert.equal(s.task.status, "hold", "второй возврат — предел SHEBER_REVIEW_MAX=2");
  assert.equal(s.task.returns, 2);
  const back = s.events.filter((e) => e.kind === "reject");
  assert.equal(back.length, 2);
  assert.match(back[1]!.text, /строже minor \(2\)/);
  assert.ok(s.task.body.includes("## Замечания линз — возврат 2"));
  assert.ok(!s.events.some((e) => e.text.startsWith("повторный круг:")));
});

test("Jev видит «Известные пределы» задачи", async (t) => {
  const asked: unknown[] = [];
  const jev: JevClient = {
    async ask(state) {
      asked.push(state);
      return null;
    },
  };
  await twoRounds(t, ROUND1, "- a.ts:15 — вне цели", jev);
  assert.equal(asked.length, 1, "второй круг чистый — Jev не спрашивают");
  assert.equal((asked[0] as { task: { known_limits?: string } }).task.known_limits, undefined, "в первом круге раздела ещё нет");
  const asked2: unknown[] = [];
  const jev2: JevClient = {
    async ask(state) {
      asked2.push(state);
      return null;
    },
  };
  await twoRounds(t, (lens) => (lens === "security" ? [F("security", "a.ts", 2, "major", "снова")] : []), "- a.ts:15 — вне цели", jev2);
  assert.equal(asked2.length, 2);
  assert.equal((asked2[1] as { task: { known_limits?: string } }).task.known_limits, "- a.ts:15 — вне цели");
});

// ---------- границы задачи, итог и предел возвратов (SPR-84) ----------

test("outOfScope и applyBoundaries: major по ссылке «путь:строка» в любом из двух разделов — minor; critical и голое упоминание файла — нет", () => {
  const body = "## Цель\nx\n## Вне задачи\n<!-- шаблон -->\n- a.ts:10 — другая задача\nфайл b.ts трогать не надо\n## Итог\nготово";
  const outside = outOfScope(body);
  assert.equal(outside, "- a.ts:10 — другая задача\nфайл b.ts трогать не надо");
  assert.equal(outOfScope("## Вне задачи\n<!-- пусто -->\n## Итог"), null);
  assert.equal(outOfScope("## Цель\nx"), null);
  const r = applyBoundaries(
    [
      F("errors", "a.ts", 12, "major", "в «Вне задачи» рядом со строкой"),
      F("errors", "a.ts", 30, "major", "тот же файл, другое место"),
      F("errors", "b.ts", 5, "major", "файл назван без строки"),
      F("errors", "a.ts", 10, "critical", "critical держит слияние"),
      F("errors", "c.ts", 3, "major", "в пределах"),
      F("errors", "a.ts", 11, "minor", "уже minor"),
    ],
    { limits: "- c.ts:3 — сознательно", outside },
  );
  assert.deepEqual(
    r.findings.map((f) => f.severity),
    ["minor", "major", "major", "critical", "minor", "minor"],
  );
  assert.deepEqual(r.excluded.map((e) => [e.finding.text, e.source, e.finding.severity]), [
    ["в «Вне задачи» рядом со строкой", "Вне задачи", "major"],
    ["в пределах", "Известные пределы", "major"],
  ]);
  const none = applyBoundaries([F("errors", "a.ts", 10, "major")], { limits: null, outside: null });
  assert.equal(none.findings[0]!.severity, "major");
  assert.deepEqual(none.excluded, []);
});

test("guardFindings: прежнее замечание другой линзы не оправдывает повтор — память линз раздельная", () => {
  const delta = new Map<string, DeltaHunks>([["errors", deltaHunks(PATCH)]]) as Map<LensFinding["lens"], DeltaHunks>;
  const earlier: EarlierFinding[] = [{ finding: F("tests", "a.ts", 20, "major"), line: 20, limit: false }];
  const g = guardFindings([F("errors", "a.ts", 20, "major", "новая у errors")], { delta, earlier });
  assert.equal(g.findings[0]!.severity, "minor");
  assert.equal(g.seen.length, 1);
});

test("lensPrompt: «Вне задачи» идёт в задание; повторный круг называет дифф от прошлого коммита предметом проверки", () => {
  const base = { lens: "errors" as const, taskId: "SPR-1-X", taskFile: "/f.md", cwd: "/wt", mainBranch: "main" };
  assert.doesNotMatch(lensPrompt(base), /Вне задачи/);
  const p = lensPrompt({ ...base, outside: "- a.ts:10 — другая задача", memory: { round: 2, head: "b".repeat(40), earlier: [] } });
  assert.match(p, /Раздел «Вне задачи»[^\n]*\n- a\.ts:10 — другая задача/);
  assert.match(p, /Предмет проверки — только дифф от него: git diff b{40}\.\.task\/SPR-1-X/);
});

test("withLensSummary: блок в «Итог» после авторского текста; повтор заменяет блок, дублей нет; нет «Итога» — создаётся", () => {
  const m = [F("security", "a.ts", 3, "minor", "мелочь"), F("security", "b.ts", 4, "minor", "ещё")];
  const body = "## Цель\nx\n\n## Критерии готовности\n- [x] a\n\n## Итог\nавторский текст\n\n## Журнал\n- запись\n";
  const once = withLensSummary(body, m);
  assert.ok(once.includes("## Итог\nавторский текст\n\n### Замечания линз, принятые без возврата\n- a.ts:3 — [security, minor] мелочь\n- b.ts:4 — [security, minor] ещё\n\n## Журнал"), once);
  assert.ok(once.includes("- [x] a"));
  assert.equal(withLensSummary(once, m), once, "повторная доставка тот же результат");
  const twice = withLensSummary(once, [m[0]!]);
  assert.equal(twice.split("Замечания линз, принятые").length, 2);
  assert.ok(!twice.includes("b.ts:4"), "блок заменён, а не дополнен");
  assert.ok(twice.includes("авторский текст") && twice.includes("## Журнал\n- запись"));
  assert.equal(withLensSummary(body, []), body);
  const noSummary = withLensSummary("## Цель\nx", m);
  assert.ok(noSummary.includes("## Итог\n\n### Замечания линз, принятые без возврата\n- a.ts:3"));
});

function boardWithTask(returns: number, status: "review" | "done" = "done") {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/lens-limit-demo" }), "2026-12-10 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  const ID = "SPR-9-X-LIMIT";
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: ["a.ts"], strict_security: true }));
  updateTask(db, pid, ID, { status, lenses_pending: true, returns, body: "## Цель\nx\n\n## Итог\nавторский итог\n" });
  return { db, pid, board, ID };
}

test("lensesDone: предел возвратов — minor проходят на любом счёте и пишутся в «Итог», major/critical держат (до порога, на нём, после resume)", () => {
  const minor = [F("security", "a.ts", 3, "minor", "мелочь")];
  // minor: возвратов 0, 1 (порог 2 ровно на нём), 5 — всегда дальше, без паузы
  for (const n of [0, 1, 5]) {
    const s = boardWithTask(n);
    const t = s.board.lensesDone(s.pid, s.ID, { findings: minor, notes: [] });
    assert.equal(t.status, "done", `returns=${n}`);
    assert.equal(t.returns, n);
    const ev = listEvents(s.db, s.pid, s.ID);
    assert.ok(!ev.some((e) => e.kind === "hold_auto" || e.kind === "reject"), `returns=${n}`);
    const body = getTaskDetail(s.db, s.pid, s.ID)!.body;
    assert.ok(body.includes("авторский итог\n\n### Замечания линз, принятые без возврата\n- a.ts:3 — [security, minor] мелочь"), body);
  }
  // blocker: до порога — возврат в new, на пороге — hold
  for (const sev of ["major", "critical"] as const) {
    const below = boardWithTask(0);
    const t0 = below.board.lensesDone(below.pid, below.ID, { findings: [F("security", "a.ts", 3, sev), ...minor], notes: [] });
    assert.equal(t0.status, "new", sev);
    assert.equal(t0.returns, 1);
    const at = boardWithTask(1);
    const t1 = at.board.lensesDone(at.pid, at.ID, { findings: [F("security", "a.ts", 3, sev)], notes: [] });
    assert.equal(t1.status, "hold", sev);
    assert.ok(listEvents(at.db, at.pid, at.ID).some((e) => e.kind === "hold_auto"));
    assert.ok(!getTaskDetail(at.db, at.pid, at.ID)!.body.includes("принятые без возврата"), "blocker — отчёта о принятых нет");
  }
});

test("lensesDone: повторная доставка не дублирует отчёт; перемещённая владельцем задача не перезаписывается", () => {
  const minor = [F("security", "a.ts", 3, "minor", "мелочь")];
  const s = boardWithTask(0);
  s.board.lensesDone(s.pid, s.ID, { findings: minor, notes: [] });
  const once = getTaskDetail(s.db, s.pid, s.ID)!.body;
  updateTask(s.db, s.pid, s.ID, { lenses_pending: true });
  s.board.lensesDone(s.pid, s.ID, { findings: minor, notes: [] });
  assert.equal(getTaskDetail(s.db, s.pid, s.ID)!.body, once);
  // владелец сдвинул задачу, пока шли линзы: тело и статус как есть
  const moved = boardWithTask(0);
  updateTask(moved.db, moved.pid, moved.ID, { status: "new", lenses_pending: true });
  const before = getTaskDetail(moved.db, moved.pid, moved.ID)!.body;
  const t = moved.board.lensesDone(moved.pid, moved.ID, { findings: minor, notes: [] });
  assert.equal(t.status, "new");
  assert.equal(getTaskDetail(moved.db, moved.pid, moved.ID)!.body, before);
});

test("первый круг: major из «Вне задачи» не возвращает задачу, другой дефект в том же файле — возвращает; critical держит", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) =>
      lens === "security" && round === 1
        ? [F("security", "a.ts", 2, "major", "в границах"), F("security", "a.ts", 15, "major", "настоящий дефект рядом в файле")]
        : [],
    null,
    undefined,
    { outside: "- a.ts:2 — другая задача\n<!-- комментарий -->" },
  );
  assert.equal(s.afterFirst.status, "new");
  assert.deepEqual(s.afterFirst.findings?.map((f) => `${f.line} ${f.severity}`), ["2 minor", "15 major"]);
  const ev = s.events.filter((e) => e.who === "lenses").map((e) => e.text);
  assert.ok(ev.some((n) => n.includes("Вне задачи: - a.ts:2 — [security, major] в границах (было major)")), ev.join("\n--\n"));
  assert.ok(s.jobs[0]!.prompt.includes("Раздел «Вне задачи»"));
});

test("первый круг: critical в «Вне задачи» всё равно держит задачу (решение владельца: blocker = major и critical, critical не исключается)", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) => (lens === "security" && round === 1 ? [F("security", "a.ts", 2, "critical", "утечка")] : []),
    null,
    undefined,
    { outside: "- a.ts:2 — другая задача" },
  );
  assert.equal(s.afterFirst.status, "new");
  assert.equal(s.afterFirst.findings?.[0]?.severity, "critical");
});

test("история прошлого круга недоступна: диагностика в журнале, линза смотрит как на первом круге", async (t) => {
  const s = await twoRounds(t, (lens, round) => (lens === "security" && round === 1 ? [F("security", "a.ts", 2, "major", "нет проверки")] : []), null, undefined, { staleRound: true });
  assert.equal(s.afterFirst.status, "new", "major на первом диффе не понижен");
  const ev = s.events.filter((e) => e.who === "lenses").map((e) => e.text);
  assert.ok(ev.includes("линза security: коммит прошлого круга недоступен — смотрит весь дифф как на первом круге"), ev.join("\n--\n"));
  assert.doesNotMatch(s.jobs[0]!.prompt, /круг линз по задаче/);
});
