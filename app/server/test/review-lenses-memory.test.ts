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
import { createLensRunner, lensPrompt, lensReturnSection } from "../src/core/lenses.ts";
import {
  changedNear,
  deltaHunks,
  guardFindings,
  knownLimits,
  limitRefs,
  mapLine,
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
    { finding: F("tests", "a.ts", 20, "major", "не исправлено"), line: 20, limit: false },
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
    earlier: [...earlier, { finding: F("security", "a.ts", 30, "major"), line: 31, limit: false }],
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
  assert.match(p, /Это 2-й круг линз по задаче\. Прошлый круг смотрел коммит aaaaaaaaaaaa; что изменилось с тех пор: git diff a{40}\.\.task\/SPR-1-X\./);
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

async function twoRounds(t: { after: (fn: () => void) => void }, answer: Answer, limits: string | null, jev?: JevClient) {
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
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: ID, scope: ["a.ts"], complexity: "hard" }));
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
  updateTask(db, pid, ID, { status: "done", lenses_pending: true });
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
    : lens === "errors"
      ? [F("errors", "a.ts", 2, "major", "нет проверки")]
      : lens === "tests"
        ? [F("tests", "a.ts", 15, "major", "ветка без теста")]
        : [];

test("повторный круг: новое на старом коде и объяснённый повтор — minor, задача идёт дальше; задания помнят прошлый круг", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) =>
      round === 1
        ? ROUND1(lens, round)
        : lens === "errors"
          ? [F("errors", "a.ts", 10, "major", "новая находка на старом коде")]
          : lens === "tests"
            ? [F("tests", "a.ts", 15, "major", "ветка без теста")]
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
    ["errors 10 minor", "tests 15 minor"],
  );
  assert.equal(s.events.filter((e) => e.kind === "reject").length, 1);
  const notes = s.events.filter((e) => e.who === "lenses").map((e) => e.text);
  assert.ok(
    notes.includes(
      "повторный круг: замечания на строках, которые прошлый круг уже видел, понижены до minor — 1\n- a.ts:10 — [errors, major] новая находка на старом коде",
    ),
    notes.join("\n---\n"),
  );
  assert.ok(notes.includes("повтор замечаний, объяснённых в «Известных пределах», понижен до minor — 1\n- a.ts:15 — [tests, major] ветка без теста"));
  assert.ok(notes.some((n) => n.startsWith("линзы: только мелкие замечания (2)")));

  // круги записаны: коммит и ответившие линзы
  const rounds = listLensRounds(s.db, s.pid, s.ID);
  assert.deepEqual(rounds.map((r) => r.head), [s.first, s.second]);
  assert.deepEqual(rounds[0]!.lenses.sort(), ["errors", "security", "tests"]);
  assert.deepEqual(rounds[0]!.findings.map((f) => `${f.lens} ${f.severity}`), ["errors major", "tests major"]);

  // задания: первый круг — без памяти, второй — с коммитом первого и прежними замечаниями своей линзы
  const prompts = (agent: string) => s.jobs.filter((j) => j.agent === agent).map((j) => j.prompt);
  const [e1, e2] = prompts("lens-errors");
  assert.doesNotMatch(e1!, /круг линз/);
  assert.ok(e2!.includes(`Это 2-й круг линз по задаче. Прошлый круг смотрел коммит ${s.first.slice(0, 12)}`));
  assert.ok(e2!.includes(`git diff ${s.first}..task/${s.ID}`));
  assert.ok(e2!.includes("- a.ts:2 — [errors, major] нет проверки"));
  assert.ok(!e2!.includes("ветка без теста"), "чужие замечания — у своей линзы");
  assert.ok(e2!.includes("- a.ts:15 — тест этой ветки вне цели задачи"));
  assert.match(prompts("lens-security")[1]!, /Прошлый круг замечаний этой линзы не дал\./);
});

test("повторный круг: замечание на правке и неисправленный повтор без объяснения возвращают задачу", async (t) => {
  const s = await twoRounds(
    t,
    (lens, round) =>
      round === 1
        ? ROUND1(lens, round)
        : lens === "errors"
          ? [F("errors", "a.ts", 2, "major", "правка снова без проверки")]
          : lens === "tests"
            ? [F("tests", "a.ts", 16, "major", "ветка без теста")]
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
  await twoRounds(t, (lens) => (lens === "errors" ? [F("errors", "a.ts", 2, "major", "снова")] : []), "- a.ts:15 — вне цели", jev2);
  assert.equal(asked2.length, 2);
  assert.equal((asked2[1] as { task: { known_limits?: string } }).task.known_limits, "- a.ts:15 — вне цели");
});
