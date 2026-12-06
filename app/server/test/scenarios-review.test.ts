import { after, test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { RunSchema, StartRunnersResultSchema, TaskSchema, UsageSchema } from "@sheberhana/shared";
import type { TaskEvent } from "@sheberhana/shared";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { makeScenario, until } from "./helpers/scenario.ts";
import type { Scenario } from "./helpers/scenario.ts";

// Разделы 6а, 6б, 6в, 6b и 7 tests/run.sh на сервисе с поддельным адаптером — только через API.
// Сообщения assert — те же фразы, что у want в run.sh. Раздел 6 «Роли в движках» сюда не входит.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const has = (events: { text: string }[], part: string) => events.some((e) => e.text.includes(part));
const RunsSchema = z.array(z.object({ run: RunSchema, usage: UsageSchema.nullable() }));
const TasksSchema = z.array(TaskSchema);

const open: Scenario[] = [];
after(async () => {
  for (const s of open) await s.close();
});
async function scenario(): Promise<Scenario> {
  const s = await makeScenario();
  open.push(s);
  return s;
}

async function setReview(s: Scenario, review: boolean, autoMerge?: boolean): Promise<void> {
  const body: Record<string, boolean> = { review };
  if (autoMerge !== undefined) body.auto_merge = autoMerge;
  const r = await s.api("PATCH", `/api/projects/${s.projectId}`, body);
  assert.equal(r.status, 200, `PATCH проекта: ${JSON.stringify(r.body)}`);
}

async function start(s: Scenario, body: Record<string, unknown>) {
  const r = await s.api("POST", "runners", { engine: "fake", ...body });
  assert.equal(r.status, 201, `запуск исполнителей: ${JSON.stringify(r.body)}`);
  return StartRunnersResultSchema.parse(r.body);
}

// «ОДОБРЕНО» от другого, чем последний «взял в работу» (approved_by_other в run.sh)
function approvedByOther(events: TaskEvent[]): boolean {
  let w = "";
  let a = "";
  for (const e of events) {
    if (e.text === "взял в работу") w = e.who;
    if (e.text.startsWith("ОДОБРЕНО")) a = e.who;
  }
  return a !== "" && w !== "" && a !== w;
}

test("6а. Этап проверки", async () => {
  const s = await scenario();
  const R = "SPR-1-R-REV";
  await s.mk(R, "r/**");
  await s.mk("SPR-1-S-OVER", "r/x/**");
  await setReview(s, true);
  assert.equal((await s.api("POST", `tasks/${R}/take`, { agent: "w1" })).status, 200);
  assert.equal((await s.api("POST", `tasks/${R}/done`, { force: true })).status, 200);

  const inReview = await s.task(R);
  assert.ok(inReview.status === "review" && has(inReview.events, "ждёт проверки"), "SHEBER_REVIEW=1: done кладёт в review/");

  const over = await s.api("POST", "tasks/SPR-1-S-OVER/take", { agent: "w9" });
  assert.ok(
    over.status >= 400 && (await s.task("SPR-1-S-OVER")).status === "new",
    "пока задача на проверке, пересекающуюся не взять",
  );

  const selfAny = await s.api("POST", "review", { agent: "w1" });
  const selfId = await s.api("POST", "review", { agent: "w1", id: R });
  assert.ok(selfAny.status >= 400 && selfId.status >= 400, "автор не берёт свою задачу на проверку");

  const w2 = await s.api("POST", "review", { agent: "w2" });
  const taken = await s.task(R);
  assert.ok(
    w2.status === 200 && w2.body?.id === R && taken.reviewer === "w2" && has(taken.events, "взял на проверку"),
    "другой исполнитель берёт",
  );

  const w3Any = await s.api("POST", "review", { agent: "w3" });
  const w3Id = await s.api("POST", "review", { agent: "w3", id: R });
  assert.ok(w3Any.status >= 400 && w3Id.status >= 400, "второй проверяющий ту же задачу не берёт");

  // sheber ps / BOARD.md: в этапе 2 — список задач на проверке (страница — этап 3)
  const reviewList = TasksSchema.parse((await s.api("GET", "tasks?status=review")).body);
  assert.ok(reviewList.some((t) => t.id === R && t.reviewer === "w2"), "sheber ps знает задачу проверяющего");
  assert.ok(
    reviewList.length === 1 && reviewList[0]?.owner === "w1" && reviewList[0]?.reviewer === "w2",
    "BOARD.md: раздел «На проверке» с проверяющим",
  );

  const apW3 = await s.api("POST", `tasks/${R}/approve`, { agent: "w3" });
  const apW1 = await s.api("POST", `tasks/${R}/approve`, { agent: "w1" });
  const rjW1 = await s.api("POST", `tasks/${R}/reject`, { agent: "w1", text: "x" });
  assert.ok(
    apW3.status >= 400 && apW1.status >= 400 && rjW1.status >= 400 && (await s.task(R)).status === "review",
    "решение — только у проверяющего, не у автора",
  );

  // w2 — ручной агент вне пула: «умер» = нет активности дольше 0 минут
  assert.equal((await s.api("POST", "reap", { minutes: 0 })).status, 200);
  const reaped = await s.task(R);
  assert.ok(
    reaped.status === "review" && !reaped.reviewer && has(reaped.events, "проверка освобождена"),
    "reap освобождает проверку умершего",
  );

  assert.equal((await s.api("POST", "review", { agent: "w2", id: R })).status, 200);
  const noText = await s.api("POST", `tasks/${R}/reject`, { agent: "w2" });
  assert.ok(noText.status === 400 && (await s.task(R)).status === "review", "reject без замечаний — отказ");

  assert.equal((await s.api("POST", `tasks/${R}/reject`, { agent: "w2", text: "поправь тесты" })).status, 200);
  const back = await s.task(R);
  assert.ok(
    back.status === "new" &&
      has(back.events, "ВОЗВРАЩЕНА С ПРОВЕРКИ: поправь тесты") &&
      !back.owner &&
      !back.reviewer &&
      back.returns === 1,
    "reject: в new/, журнал, owner и reviewer пусты",
  );

  assert.equal((await s.api("POST", `tasks/${R}/take`, { agent: "w1" })).status, 200);
  assert.equal((await s.api("POST", `tasks/${R}/done`, { force: true })).status, 200);
  assert.equal((await s.api("POST", "review", { agent: "w2" })).status, 200);
  assert.equal((await s.api("POST", `tasks/${R}/approve`, { agent: "w2", text: "хорошо" })).status, 200);
  const ok = await s.task(R);
  assert.ok(
    ok.status === "done" && ok.reviewer === "w2" && has(ok.events, "ОДОБРЕНО: хорошо"),
    "approve: в done/, reviewer заполнен, ОДОБРЕНО",
  );

  // SHEBER_REVIEW_MAX в приложении не настраивается: предел — 2 возврата
  const T = "SPR-1-T-MAX";
  await s.mk(T, "t/**");
  for (const text of ["опять", "снова"]) {
    assert.equal((await s.api("POST", `tasks/${T}/take`, { agent: "w1" })).status, 200);
    assert.equal((await s.api("POST", `tasks/${T}/done`, { force: true })).status, 200);
    assert.equal((await s.api("POST", "review", { agent: "w2", id: T })).status, 200);
    assert.equal((await s.api("POST", `tasks/${T}/reject`, { agent: "w2", text })).status, 200);
  }
  const max = await s.task(T);
  assert.ok(
    max.status === "hold" && (max.hold_reason ?? "").startsWith("проверка вернула 2 раз"),
    "после SHEBER_REVIEW_MAX возвратов — на паузу",
  );

  await setReview(s, false);
  await s.mk("SPR-1-U-PLAIN", "u/**");
  assert.equal((await s.api("POST", "tasks/SPR-1-U-PLAIN/take", { agent: "w1" })).status, 200);
  assert.equal((await s.api("POST", "tasks/SPR-1-U-PLAIN/done", { force: true })).status, 200);
  assert.equal((await s.task("SPR-1-U-PLAIN")).status, "done", "без SHEBER_REVIEW done кладёт в done/");
});

test("6б. Черновики", async () => {
  const s = await scenario();
  await s.mk("SPR-1-D-DRAFT", "d/**", "P0", { draft: true });
  assert.equal((await s.task("SPR-1-D-DRAFT")).status, "draft", "sheber new под SHEBER_ROLE=lead ставит status: draft");
  await s.mk("SPR-1-D-PLAIN", "dp/**");
  assert.equal((await s.task("SPR-1-D-PLAIN")).status, "new", "sheber new без SHEBER_ROLE — status: new");

  const take = await s.api("POST", "tasks/SPR-1-D-DRAFT/take", { agent: "w1" });
  assert.ok(take.status >= 400 && (await s.task("SPR-1-D-DRAFT")).status === "draft", "take не берёт черновик");
  assert.ok(String(take.body?.message).includes("черновик"), "take называет причину");

  const next = await s.api("POST", "next", { agent: "w1" });
  assert.ok(
    next.status === 200 && next.body?.id === "SPR-1-D-PLAIN" && (await s.task("SPR-1-D-DRAFT")).status === "draft",
    "next пропускает черновик (берёт обычную)",
  );
  assert.equal((await s.api("POST", "next", { agent: "w2" })).status, 404, "next не берёт, если остались одни черновики");

  const list = TasksSchema.parse((await s.api("GET", "tasks")).body);
  assert.ok(list.some((t) => t.id === "SPR-1-D-DRAFT" && t.status === "draft"), "доска помечает черновик");

  assert.equal((await s.api("POST", "tasks/ready", { ids: ["SPR-1-D-DRAFT"] })).status, 200);
  assert.equal((await s.task("SPR-1-D-DRAFT")).status, "new", "ready снимает черновик");
  const after = await s.api("POST", "tasks/SPR-1-D-DRAFT/take", { agent: "w2" });
  assert.ok(
    after.status === 200 && (await s.task("SPR-1-D-DRAFT")).status === "work",
    "после ready задача берётся как обычная",
  );

  await s.mk("SPR-1-D-ALL", "da/**", "P2", { draft: true });
  assert.equal((await s.api("POST", "tasks/ready", { all: true })).status, 200);
  assert.equal((await s.task("SPR-1-D-ALL")).status, "new", "ready --all снимает все черновики");
});

test("6в. Исполнители проверяют друг друга", async () => {
  const s = await scenario();
  await setReview(s, true);
  await s.mk("SPR-1-V-OK", "v/ok/**");
  await s.mk("SPR-1-V-REJECT", "v/rej/**");
  await s.mk("SPR-1-V-NODECIDE", "v/nd/**");
  await start(s, { count: 2, auto_merge: true });
  await s.waitIdle();

  const ok = await s.task("SPR-1-V-OK");
  const rej = await s.task("SPR-1-V-REJECT");
  const files = (await s.git("ls-tree", "--name-only", "master")).split("\n");
  assert.ok(
    ok.status === "done" &&
      !!ok.merged &&
      rej.status === "done" &&
      !!rej.merged &&
      files.includes("SPR-1-V-OK.txt") &&
      files.includes("SPR-1-V-REJECT.txt"),
    "обе задачи одобрены и влиты",
  );
  assert.ok(approvedByOther(ok.events) && approvedByOther(rej.events), "одобрил не тот, кто делал");
  assert.ok(has(rej.events, "ВОЗВРАЩЕНА С ПРОВЕРКИ"), "…-REJECT возвращалась с проверки");
  assert.ok(has(ok.events, "переведена на проверку"), "страховка: закрытая без SHEBER_REVIEW ушла на проверку");
  const okRuns = RunsSchema.parse((await s.api("GET", "runs?task=SPR-1-V-OK")).body);
  assert.ok(okRuns.some((r) => r.run.role === "reviewer"), "в usage.tsv есть роль reviewer");
  assert.ok(has(ok.events, "расход проверки"), "расход проверки в журнале задачи");
  const nd = await s.task("SPR-1-V-NODECIDE");
  assert.ok(
    nd.status === "hold" && /^проверяющий .* завершился, не вынеся решения/.test(nd.hold_reason ?? ""),
    "проверка без решения — на паузу с причиной",
  );

  await s.mk("SPR-1-V-SOLO", "v/solo/**");
  const solo = await start(s, { count: 1 });
  assert.ok((solo.warning ?? "").includes("проверять будет некому"), "run 1 с SHEBER_REVIEW=1 предупреждает");
  await s.waitIdle();
  const log = await s.log(solo.started[0] ?? "");
  assert.ok(
    log.some((l) => l.includes("проверить некому: нужен ещё исполнитель")),
    "один исполнитель выходит сам",
  );
  const soloTask = await s.task("SPR-1-V-SOLO");
  assert.ok(soloTask.status === "review" && !soloTask.reviewer, "его задача ждёт в review/");
});

// Причина нестабильности 6в: «done без проверки» ставит задачу в done, а в review её переводит
// исполнитель-автор только после конца запуска. Под нагрузкой это окно длинное, и сосед,
// не видя ни work, ни review, выходил — проверять становилось некому. Здесь окно растянуто нарочно.
test("6в. Сосед дожидается задачи, закрытой без проверки, пока автор не переведёт её на проверку", async () => {
  const fake = createFakeAdapter({ delayMs: 200 });
  const slowEnd: EngineAdapter = {
    name: "slowend",
    async *run(job) {
      for await (const ev of fake.run(job)) {
        if (ev.type === "end" && job.role === "worker" && job.taskId) await sleep(800);
        yield ev;
      }
    },
  };
  const s = await makeScenario({ engines: { slowend: slowEnd } });
  open.push(s);
  await setReview(s, true);
  await s.mk("SPR-1-V-OK", "v/ok/**");
  await start(s, { engine: "slowend", count: 2, auto_merge: true });
  await s.waitIdle();

  const ok = await s.task("SPR-1-V-OK");
  assert.ok(has(ok.events, "переведена на проверку"), "закрытая без проверки ушла на проверку");
  assert.ok(ok.status === "done" && !!ok.merged && approvedByOther(ok.events), "сосед дождался, одобрил, задача влита");
});

// Окно «сосед ждёт опроса»: автор задачи в review видит соседа живым, но без задачи в руках (тот спит
// между опросами), и уходил с «проверить некому». Сосед просыпался, возвращал задачу, переделывал сам —
// и проверять переделку было некому. Опрос растянут нарочно: X сдаёт OK и спит, Y долго делает REJECT.
test("6в. Автор не уходит, пока живой сосед спит между опросами", async () => {
  const fake = createFakeAdapter({ delayMs: 50 });
  const slowReject: EngineAdapter = {
    name: "slowreject",
    async *run(job) {
      if (job.role === "worker" && job.taskId === "SPR-1-V-REJECT") await sleep(600);
      yield* fake.run(job);
    },
  };
  const s = await makeScenario({ engines: { slowreject: slowReject }, pollMs: 1500 });
  open.push(s);
  await setReview(s, true);
  await s.mk("SPR-1-V-OK", "v/ok/**", "P1");
  await s.mk("SPR-1-V-REJECT", "v/rej/**", "P2");
  await start(s, { engine: "slowreject", count: 2, auto_merge: true });
  await s.waitIdle();

  const ok = await s.task("SPR-1-V-OK");
  const rej = await s.task("SPR-1-V-REJECT");
  assert.ok(ok.status === "done" && !!ok.merged, "…-OK одобрена и влита");
  assert.ok(has(rej.events, "ВОЗВРАЩЕНА С ПРОВЕРКИ"), "…-REJECT возвращалась с проверки");
  assert.ok(rej.status === "done" && !!rej.merged && approvedByOther(rej.events), "переделку проверил другой, задача влита");
});

// Второе окно 6в: пока сосед вливает одобренную задачу (под нагрузкой check при слиянии долгий), автор
// задачи в review уходил с «проверить некому». Сосед после слияния возвращал её, переделывал сам —
// и проверять переделку было уже некому. Порядок задан явно: X долго делает NODECIDE, Y тем временем делает
// OK и REJECT; X одобряет OK и долго вливает её (check медленный только в копии слияния), Y ждёт с REJECT в review.
test("6в. Автор не уходит, пока сосед вливает одобренную задачу", async () => {
  const fake = createFakeAdapter({ delayMs: 50 });
  const ordered: EngineAdapter = {
    name: "ordered",
    async *run(job) {
      if (job.role === "worker" && job.taskId === "SPR-1-V-NODECIDE") await sleep(600);
      yield* fake.run(job);
    },
  };
  const s = await makeScenario({ engines: { ordered } });
  open.push(s);
  await setReview(s, true);
  const slowMerge = 'case "$PWD" in */.merge) sleep 1.5;; esac; test "$(cat shared.txt)" != bad';
  await s.mk("SPR-1-V-NODECIDE", "v/nd/**", "P1");
  await s.mk("SPR-1-V-OK", "v/ok/**", "P2", { check: slowMerge });
  await s.mk("SPR-1-V-REJECT", "v/rej/**");
  await start(s, { engine: "ordered", count: 2, auto_merge: true });
  await s.waitIdle();

  const ok = await s.task("SPR-1-V-OK");
  const rej = await s.task("SPR-1-V-REJECT");
  assert.ok(ok.status === "done" && !!ok.merged, "…-OK одобрена и влита");
  assert.ok(has(rej.events, "ВОЗВРАЩЕНА С ПРОВЕРКИ"), "…-REJECT возвращалась с проверки");
  assert.ok(rej.status === "done" && !!rej.merged && approvedByOther(rej.events), "переделку проверил другой, задача влита");
});

// Третье окно 6в: автор вызвал done, а его запуск ещё доживает хвост; за это время сосед вернул задачу
// и взял её в работу сам. Автор, увидев задачу в work, ставил на паузу чужую работу («…завершился, не закрыв задачу»).
test("6в. Конец запуска автора не трогает задачу, которую уже взял другой", async () => {
  const fake = createFakeAdapter({ delayMs: 50 });
  let workerRuns = 0;
  const tail: EngineAdapter = {
    name: "tail",
    async *run(job) {
      const n = job.role === "worker" && job.taskId === "SPR-1-V-REJECT" ? ++workerRuns : 0;
      if (n === 2) await sleep(1000); // переделка идёт долго: задача остаётся в work у второго
      for await (const ev of fake.run(job)) {
        if (ev.type === "end" && n === 1) await sleep(600); // хвост первого запуска после done
        yield ev;
      }
    },
  };
  const s = await makeScenario({ engines: { tail } });
  open.push(s);
  await setReview(s, true);
  await s.mk("SPR-1-V-REJECT", "v/rej/**");
  await start(s, { engine: "tail", count: 2, auto_merge: true });
  await s.waitIdle();

  const rej = await s.task("SPR-1-V-REJECT");
  assert.equal(workerRuns, 2, "задачу делали дважды: до и после возврата");
  assert.ok(!has(rej.events, "не закрыв задачу"), "чужая работа не ушла на паузу");
  assert.ok(rej.status === "done" && !!rej.merged && approvedByOther(rej.events), "переделка проверена другим и влита");
});

test("6b. Исполнитель ждёт соседа, пока очередь не кончится", async () => {
  const s = await scenario();
  await s.mk("SPR-1-W-ONE", "w/one/**");
  await s.mk("SPR-1-W-TWO", "w/one/two/**");
  await s.mk("SPR-1-W-THREE", "w/one/three/**");
  const r1 = await start(s, { count: 2, auto_merge: true });
  await s.waitIdle();
  const statuses = await Promise.all(["SPR-1-W-ONE", "SPR-1-W-TWO", "SPR-1-W-THREE"].map(async (id) => (await s.task(id)).status));
  assert.ok(statuses.every((st) => st === "done"), "цепочка пересекающихся задач закрыта целиком");
  const logs1 = await Promise.all(r1.started.map((n) => s.log(n)));
  assert.ok(
    r1.started.length === 2 &&
      logs1.every((l) => l.some((x) => x.includes("задач больше нет"))) &&
      logs1.every((l) => l.some((x) => x.includes("→ SPR-1-W-"))),
    "оба исполнителя дожили до конца очереди",
  );

  await s.mk("SPR-1-W-STUCK", "w/s/**", "P2", { depends_on: ["SPR-1-NO-SUCH"] });
  const r2 = await start(s, { count: 2 });
  await s.waitIdle();
  const logs2 = await Promise.all(r2.started.map((n) => s.log(n)));
  assert.ok(
    r2.started.length === 2 && logs2.every((l) => l.some((x) => x.includes("задач больше нет"))),
    "невыполнимая очередь: исполнители выходят сами",
  );
});

test("7. Остановка", async () => {
  const s = await scenario();
  await s.mk("SPR-1-I-SLOW", "i/**");
  await start(s, { count: 1 });
  // останавливаем, когда запуск уже идёт (задача в работе, запуск записан), а не через фиксированную секунду
  await until(async () => {
    const runs = RunsSchema.parse((await s.api("GET", "runs")).body);
    return (await s.task("SPR-1-I-SLOW")).status === "work" && runs.some((r) => r.run.status === "running");
  }, "запуск SPR-1-I-SLOW не начался");
  assert.equal((await s.api("POST", "runners/stop", {})).status, 200);
  assert.equal((await s.task("SPR-1-I-SLOW")).status, "new", "после stop задача снова свободна");
  assert.ok(!(await s.runners()).some((r) => r.alive), "процессов не осталось");
  const runs = RunsSchema.parse((await s.api("GET", "runs")).body);
  assert.ok(runs.length > 0 && !runs.some((r) => r.run.status === "running"), "замки сняты");
});
