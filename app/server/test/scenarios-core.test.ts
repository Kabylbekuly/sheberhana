import { after, test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { RunSchema, TaskSchema, UsageSchema, UsageSummarySchema } from "@sheberhana/shared";
import { clearFuse, getFuse } from "../src/db/fuse.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import { makeScenario } from "./helpers/scenario.ts";
import type { Scenario } from "./helpers/scenario.ts";

// Разделы 1–5а tests/run.sh на сервисе с поддельным адаптером — только через API.
// Сообщения assert — те же фразы, что у want в run.sh.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const has = (events: { text: string }[], part: string) => events.some((e) => e.text.includes(part));
const RunsSchema = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() }));

const open: Scenario[] = [];
after(async () => {
  for (const s of open) await s.close();
});
async function scenario(): Promise<Scenario> {
  const s = await makeScenario();
  open.push(s);
  return s;
}

// потолок расхода считается с начала запуска с точностью до секунды (r.started >= runStart):
// запуск, начатый в ту же секунду, что и прошлый, посчитал бы прошлый расход. Ждём только до начала следующей
// секунды (с запасом 20 мс), а не целую секунду: все прошлые запуски начались раньше этой границы.
async function nextSecond(): Promise<void> {
  await sleep(1000 - (Date.now() % 1000) + 20);
}

test("1. Захват задачи", async () => {
  const s = await scenario();
  await s.mk("SPR-1-A-ONE", "a/**");
  const tries = await Promise.all([1, 2, 3, 4].map((i) => s.api("POST", "tasks/SPR-1-A-ONE/take", { agent: `w${i}` })));
  assert.equal(tries.filter((r) => r.status === 200).length, 1, "из четырёх одновременных попыток взяла одна");

  await s.mk("SPR-1-A-TWO", "a/x/**");
  const two = await s.api("POST", "tasks/SPR-1-A-TWO/take", { agent: "w9" });
  assert.equal(two.status, 409, "пересечение scope не даёт взять вторую");

  const rel = await s.api("POST", "tasks/SPR-1-A-ONE/release", { reason: "тест" });
  assert.equal(rel.status, 200);
  await s.mk("SPR-1-B-DEP", "b/**", "P2", { depends_on: ["SPR-1-A-ONE"] });
  const dep = await s.api("POST", "tasks/SPR-1-B-DEP/take", { agent: "w9" });
  assert.equal(dep.status, 409, "зависимость не даёт взять раньше срока");
});

let s2: Scenario | undefined;

test("2. Исполнители, проверка, слияние", async () => {
  const s = (s2 = await scenario());
  // две задачи стартуют одновременно от одного коммита и правят одну строку — второе слияние обязано столкнуться
  await s.mk("SPR-1-A-ONE", "a/**");
  await s.mk("SPR-1-F-SAME", "f/**");
  const r1 = await s.api("POST", "runners", { count: 2, engine: "fake", auto_merge: true });
  assert.equal(r1.status, 201);
  await s.waitIdle();
  await s.mk("SPR-1-C-QUIT", "c/**");
  await s.mk("SPR-1-D-BAD", "d/**");
  await s.mk("SPR-1-E-NOREPORT", "e/**");
  const r2 = await s.api("POST", "runners", { count: 3, engine: "fake", auto_merge: true });
  assert.equal(r2.status, 201);
  await s.waitIdle();

  const one = await s.task("SPR-1-A-ONE");
  assert.ok(one.status === "done" && one.merged, "обычная задача закрыта и влита");

  assert.equal((await s.task("SPR-1-C-QUIT")).status, "hold", "брошенная задача ушла на паузу");

  const bad = await s.task("SPR-1-D-BAD");
  assert.ok(bad.status !== "done" && has(bad.events, "закрытие отклонено"), "сломанная работа не закрылась (check)");

  assert.notEqual((await s.task("SPR-1-E-NOREPORT")).status, "done", "без «Итога» задача не закрылась");

  const same = await s.task("SPR-1-F-SAME");
  const branches = await s.git("branch", "--list", "task/SPR-1-A-ONE", "task/SPR-1-F-SAME");
  // конфликт решает короткий запуск агента (SPR-39) — без возврата; не решил — прежний возврат
  const met = (part: string) => has(one.events, part) || has(same.events, part);
  assert.ok(
    (met("решён агентом") || met("СЛИЯНИЕ НЕ ПРОШЛО")) &&
      one.merged !== undefined &&
      same.status === "done" &&
      same.merged !== undefined &&
      branches.trim() === "",
    "конфликт при слиянии: решён агентом (или вернулась) и влита",
  );
  assert.ok(met("решён агентом"), "конфликт при слиянии решён агентом без возврата");

  const merges = (await s.git("log", "--oneline", "--merges", "master")).trim().split("\n").filter((l) => l !== "");
  assert.ok(merges.length >= 2, "основная ветка содержит обе работы");

  assert.notEqual((await s.git("show", "master:shared.txt")).trim(), "bad", "в основной ветке нет сломанного");
  // QUIT и NOREPORT падают одинаково («завершился, не закрыв задачу»): подряд — предохранитель очереди (№ 11),
  // если между ними не прошла проверка BAD (порядок трёх исполнителей не задан). Брать нечего — исполнители вышли.
  const att = await s.api("GET", `/api/dashboard/attention?project=${s.projectId}`);
  const shown = (att.body as { items: { kind: string }[] }).items.some((i) => i.kind === "fuse");
  assert.equal(shown, getFuse(s.db, s.projectId) !== null, "сработавший предохранитель — пункт «Ждёт меня»");
});

test("3. Движок, который не запускается", async () => {
  assert.ok(s2, "нужен сценарий раздела 2");
  const s = s2;
  // предохранитель раздела 2 (если сработал) снимается без снятия задач с паузы: здесь проверяется другое
  clearFuse(s.db, s.projectId);
  await s.mk("SPR-1-G-CRASH", "g/**");
  await s.mk("SPR-1-H-NEXT", "h/**");
  const r = await s.api("POST", "runners", { count: 1, engine: "fake" });
  assert.equal(r.status, 201);
  await s.waitIdle();
  assert.equal((await s.task("SPR-1-G-CRASH")).status, "new", "задача вернулась в очередь, а не на паузу");
  assert.equal((await s.task("SPR-1-H-NEXT")).status, "new", "очередь не сгорела следом");
});

test("4. Учёт расхода", async () => {
  assert.ok(s2, "нужен сценарий раздела 2");
  const s = s2;
  const runs = RunsSchema.parse((await s.api("GET", "runs")).body);
  assert.ok(runs.length >= 5, "запуски записаны в usage.tsv");

  const one = await s.task("SPR-1-A-ONE");
  assert.ok(one.cost > 0 && one.tokens > 0, "в задаче есть расход и токены");

  const sum = await s.api("GET", `/api/usage?by=task&project=${s.projectId}`);
  assert.equal(sum.status, 200);
  const usage = UsageSummarySchema.parse(sum.body);
  assert.ok(usage.total.runs > 0 && usage.total.cost_usd > 0, "sheber usage считает итог");

  // в этапе 2 интерфейса нет: «доска» — список задач со статусами
  const list = await s.api("GET", "tasks");
  const tasks = z.array(TaskSchema).parse(list.body);
  const ids = ["SPR-1-A-ONE", "SPR-1-F-SAME", "SPR-1-C-QUIT", "SPR-1-D-BAD", "SPR-1-E-NOREPORT", "SPR-1-G-CRASH", "SPR-1-H-NEXT"];
  assert.ok(
    list.status === 200 && ids.every((id) => tasks.some((t) => t.id === id && t.status !== undefined)),
    "доска-страница собрана",
  );

  // сортировка расхода — отдельный проект, расход сидируется в базу
  const b2 = await scenario();
  for (const [task, tokens, cost] of [
    ["T-LOW", 100, 0.1],
    ["T-TOPTOK", 900, 0.5],
    ["T-TOP", 500, 0.5],
    ["T-MID", 300, 0.2],
  ] as const) {
    const run = insertRun(b2.db, {
      project_id: b2.projectId,
      task_id: task,
      agent: "a",
      role: "worker",
      engine: "fake",
      model: "m",
      started: "2026-01-01 10:00:00",
    });
    insertUsage(b2.db, {
      run_id: run.id,
      status: "ok",
      turns: 3,
      input: tokens,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cost_usd: cost,
      model: "m",
    });
  }
  const sorted = UsageSummarySchema.parse((await b2.api("GET", `/api/usage?by=task&project=${b2.projectId}&period=all`)).body);
  assert.deepEqual(
    sorted.rows.map((r) => r.key),
    ["T-TOPTOK", "T-TOP", "T-MID", "T-LOW"],
    "usage task: по убыванию цены, затем токенов",
  );

  assert.ok(one.id === "SPR-1-A-ONE" && one.status === "done", "show: поля задачи");
  assert.ok(has(one.events, "влита"), "show: запись журнала о слиянии");
  const oneRuns = RunsSchema.parse((await s.api("GET", "runs?task=SPR-1-A-ONE")).body);
  const oneRow = usage.rows.find((r) => r.key === "SPR-1-A-ONE");
  assert.ok(oneRuns.length > 0 && oneRuns.length === oneRow?.runs, "show: запусков столько, сколько строк");
  const missing = await s.api("GET", `tasks/${encodeURIComponent("НЕТ_ТАКОЙ")}`);
  assert.equal(missing.status, 404, "show: несуществующая задача — ошибка");
});

let s5: Scenario | undefined;

test("5. Закрытая, но не влитая задача держит свои файлы", async () => {
  const s = (s5 = await scenario());
  await s.mk("SPR-1-J-FIRST", "j/**", "P0");
  await s.mk("SPR-1-K-OVER", "j/x/**");
  const r = await s.api("POST", "runners", { count: 1, engine: "fake" });
  assert.equal(r.status, 201);
  await s.waitIdle();
  const first = await s.task("SPR-1-J-FIRST");
  assert.ok(
    first.status === "done" && !first.merged && (await s.task("SPR-1-K-OVER")).status === "new",
    "пересекающаяся задача ждёт слияния",
  );

  await s.mk("SPR-1-K-DEP", "kd/**", "P2", { depends_on: ["SPR-1-J-FIRST"] });
  const dep = await s.api("POST", "tasks/SPR-1-K-DEP/take", { agent: "w9" });
  assert.ok(
    dep.status === 409 && String(dep.body?.message).includes("ждёт слияния SPR-1-J-FIRST"),
    "зависимость закрыта, но не влита — взять нельзя",
  );

  const merged = await s.api("POST", "merge", {});
  assert.equal(merged.status, 200);
  const takeDep = await s.api("POST", "tasks/SPR-1-K-DEP/take", { agent: "w9" });
  assert.equal(takeDep.status, 200, "после слияния зависимую можно взять");
  await s.api("POST", "tasks/SPR-1-K-DEP/release", { reason: "тест" });
  const takeOver = await s.api("POST", "tasks/SPR-1-K-OVER/take", { agent: "w9" });
  assert.equal(takeOver.status, 200, "после слияния её можно взять");
  await s.api("POST", "tasks/SPR-1-K-OVER/release", { reason: "тест" });

  // в run.sh эти задачи удаляются; удаления в API нет — убираем из очереди паузой
  for (const id of ["SPR-1-K-DEP", "SPR-1-K-OVER"]) {
    assert.equal((await s.api("POST", `tasks/${id}/hold`, { reason: "тест: вне очереди" })).status, 200);
  }
});

test("5а. Потолок расхода", async () => {
  assert.ok(s5, "нужен сценарий раздела 5");
  const s = s5;
  await s.mk("SPR-1-L-ONE", "l/**");
  await s.mk("SPR-1-M-TWO", "m/**");
  await s.mk("SPR-1-N-THREE", "n/**");
  await nextSecond();
  const r1 = await s.api("POST", "runners", { count: 1, engine: "fake", budget_usd: 0.3 });
  assert.equal(r1.status, 201);
  await s.waitIdle();
  assert.ok(
    (await s.task("SPR-1-L-ONE")).status === "done" && (await s.task("SPR-1-M-TWO")).status === "done",
    "прошлый расход не считается: две задачи сделаны",
  );
  assert.equal((await s.task("SPR-1-N-THREE")).status, "new", "третья осталась в new");
  const log1 = await s.log("fake-1");
  assert.ok(
    log1.some((l) => l.includes("потолок расхода: потрачено $0.50 из $0.30 с ")),
    "причина остановки в логе",
  );

  await s.mk("SPR-1-P-FIVE", "p/**");
  await nextSecond();
  const r2 = await s.api("POST", "runners", { count: 1, engine: "fake", budget_tokens: 1000 });
  assert.equal(r2.status, 201);
  await s.waitIdle();
  const log2 = await s.log("fake-1");
  assert.ok(
    (await s.task("SPR-1-N-THREE")).status === "done" &&
      (await s.task("SPR-1-P-FIVE")).status === "new" &&
      log2.some((l) => /потолок расхода: потрачено .* токенов/.test(l)),
    "токенный потолок: одна задача, остальная нет",
  );

  const badUsd = await s.api("POST", "runners", { count: 1, engine: "fake", budget_usd: "abc" });
  assert.equal(badUsd.status, 400, "неверный SHEBER_BUDGET — отказ");
  const badTok = await s.api("POST", "runners", { count: 1, engine: "fake", budget_tokens: 1.5 });
  assert.equal(badTok.status, 400, "неверный SHEBER_TOKEN_BUDGET — отказ");
  assert.ok(
    !(await s.runners()).some((r) => r.alive) && (await s.task("SPR-1-P-FIVE")).status === "new",
    "исполнители не запущены",
  );
});
