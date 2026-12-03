import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, DecisionSchema } from "@sheberhana/shared";
import type { Decision, TaskEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { phoneAllowed } from "../src/token.ts";
import { createBoard, isOwnerAnswer } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { listAudit } from "../src/db/audit.ts";
import { getDecision, insertDecision, listDecisions } from "../src/db/decisions.ts";
import { openDb } from "../src/db/index.ts";
import { loadFileMigrations } from "../src/db/migration-files.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listEvents } from "../src/db/tasks.ts";
import {
  isTrivialAnswer,
  planChoiceRef,
  planChoices,
  proposeFromAnswer,
  proposeFromPlan,
  subscribeDecisionProposals,
} from "../src/decisions/propose.ts";

const T0 = "2026-11-30 10:00";
const UPD = "2026-11-30 10:05:00";
const TOKEN = "t";
const auth = { authorization: `Bearer ${TOKEN}` };

function api() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, bus, token: TOKEN, version: "test", afterClose: () => db.close() });
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0).id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "" }), T0).id;
  const req = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: auth, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  return { db, bus, app, board, pid, other, req };
}

// ---------- миграция ----------

test("миграция: таблица decisions в файле, строка со значениями по умолчанию читается", () => {
  const m = loadFileMigrations().find((x) => x.name === "20261130-spr-40-server-adr");
  assert.ok(m, "файл миграции читается");
  const db = openDb(":memory:");
  const cols = (db.prepare("PRAGMA table_info(decisions)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["project_id", "num", "title", "status", "context", "decision", "alternatives", "consequences", "scope", "source_kind", "source_ref", "superseded_by", "author", "created", "decided"]) {
    assert.ok(cols.includes(c), c);
  }
  // строка со значениями по умолчанию читается
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  db.prepare("INSERT INTO decisions (project_id, num, title, created) VALUES (?, 1, 'старое', '2026-11-30 10:00:00')").run(pid);
  const d = getDecision(db, pid, 1)!;
  assert.equal(d.status, "proposed");
  assert.deepEqual(d.scope, []);
  assert.equal(d.source_kind, "manual");
  assert.equal(d.superseded_by, null);
  assert.equal(d.decided, null);
  // неверный статус база не пускает
  assert.throws(() => db.prepare("INSERT INTO decisions (project_id, num, title, status, created) VALUES (?, 2, 'x', 'maybe', '2026-11-30 10:00:00')").run(pid));
  db.close();
});

test("миграция: битый JSON scope читается как решение на весь проект", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  db.prepare("INSERT INTO decisions (project_id, num, title, scope, created) VALUES (?, 1, 'x', 'не json', '2026-11-30 10:00:00')").run(pid);
  assert.deepEqual(getDecision(db, pid, 1)!.scope, []);
  db.close();
});

// ---------- API ----------

test("API: создание, номера ADR-N по проекту, чтение и правка", async () => {
  const { app, pid, other, req } = api();
  try {
    assert.deepEqual((await req("GET", `/api/projects/${pid}/decisions`)).body, []);
    const a = await req("POST", `/api/projects/${pid}/decisions`, { title: "Храним в SQLite", decision: "node:sqlite", scope: ["app/server/src/db/"] });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const d1 = DecisionSchema.parse(a.body);
    assert.equal(d1.num, 1);
    assert.equal(d1.status, "proposed");
    assert.equal(d1.author, "owner");
    assert.equal(d1.source_kind, "manual");
    const d2 = DecisionSchema.parse((await req("POST", `/api/projects/${pid}/decisions`, { title: "Второе" })).body);
    assert.equal(d2.num, 2);
    // в другом проекте счёт свой
    const o1 = DecisionSchema.parse((await req("POST", `/api/projects/${other}/decisions`, { title: "Чужое" })).body);
    assert.equal(o1.num, 1);

    assert.deepEqual(((await req("GET", `/api/projects/${pid}/decisions`)).body as Decision[]).map((d) => d.num), [2, 1]);
    assert.equal(((await req("GET", `/api/projects/${pid}/decisions/ADR-1`)).body as Decision).title, "Храним в SQLite");
    assert.equal((await req("GET", `/api/projects/${pid}/decisions/9`)).status, 404);
    assert.equal((await req("GET", `/api/projects/999/decisions`)).status, 404);
    assert.equal((await req("POST", `/api/projects/${pid}/decisions`, { title: "" })).status, 400);

    const p = await req("PATCH", `/api/projects/${pid}/decisions/2`, { decision: "так", scope: ["web/"] });
    assert.equal(p.status, 200);
    assert.equal((p.body as Decision).decision, "так");
    assert.deepEqual((p.body as Decision).scope, ["web/"]);
    assert.equal((await req("PATCH", `/api/projects/${pid}/decisions/2`, {})).status, 400);
  } finally {
    await app.close();
  }
});

test("API: принять, отклонить, заменить; фильтры по статусу и пути; журнал действий", async () => {
  const { app, db, pid, req } = api();
  try {
    for (const title of ["A", "B", "C"]) await req("POST", `/api/projects/${pid}/decisions`, { title, ...(title === "A" ? { scope: ["app/server/"] } : {}) });
    const acc = await req("POST", `/api/projects/${pid}/decisions/1/accept`);
    assert.equal(acc.status, 200);
    assert.equal((acc.body as Decision).status, "accepted");
    assert.ok((acc.body as Decision).decided);
    // повторно принять — conflict
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/accept`)).status, 409);
    const rej = await req("POST", `/api/projects/${pid}/decisions/2/reject`);
    assert.equal((rej.body as Decision).status, "rejected");

    // заменить можно только принятое; новое-предложение при замене принимается
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/3/supersede`, { by: 1 })).status, 409);
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 1 })).status, 400);
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 2 })).status, 409);
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 42 })).status, 404);
    const sup = await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 3 });
    assert.equal(sup.status, 200, JSON.stringify(sup.body));
    assert.equal((sup.body as Decision).status, "superseded");
    assert.equal((sup.body as Decision).superseded_by, 3);
    assert.equal(getDecision(db, pid, 3)!.status, "accepted");
    // заменённое уже не принять
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/accept`)).status, 409);

    const accepted = (await req("GET", `/api/projects/${pid}/decisions?status=accepted`)).body as Decision[];
    assert.deepEqual(accepted.map((d) => d.num), [3]);
    const two = (await req("GET", `/api/projects/${pid}/decisions?status=superseded,rejected`)).body as Decision[];
    assert.deepEqual(two.map((d) => d.num), [2, 1]);
    assert.equal((await req("GET", `/api/projects/${pid}/decisions?status=maybe`)).status, 400);
    // путь: A (app/server/) и решения на весь проект; web/ — только решения на весь проект
    assert.deepEqual(((await req("GET", `/api/projects/${pid}/decisions?path=app/server/src/x.ts`)).body as Decision[]).map((d) => d.num), [3, 2, 1]);
    assert.deepEqual(((await req("GET", `/api/projects/${pid}/decisions?path=web/`)).body as Decision[]).map((d) => d.num), [3, 2]);

    const actions = listAudit(db, { project_id: pid, limit: 200 }).items.map((e) => `${e.action} ${e.target}`);
    for (const a of ["decision.create ADR-1", "decision.accept ADR-1", "decision.reject ADR-2", "decision.supersede ADR-1"]) {
      assert.ok(actions.includes(a), `${a} в ${actions.join(", ")}`);
    }
  } finally {
    await app.close();
  }
});

// ---------- предложения из ответов владельца ----------

test("ответ владельца на вопрос агента → proposed со scope задачи; «да» — без предложения", async () => {
  const { app, db, board, pid } = api();
  try {
    const id = "SPR-1-SERVER-STORE";
    board.create(pid, CreateTaskSchema.parse({ id, title: "store", scope: ["app/server/src/db/", "app/server/test/db*"] }));
    board.ask(pid, id, { question: "Где хранить вложения?", options: ["в базе", "на диске"] });
    board.answer(pid, id, { option: 2, text: "так проще бэкапить" });
    const list = listDecisions(db, pid);
    assert.equal(list.length, 1);
    const d = list[0]!;
    assert.equal(d.status, "proposed");
    assert.equal(d.title, "Где хранить вложения?");
    assert.equal(d.decision, "на диске — так проще бэкапить");
    assert.match(d.context, /Где хранить вложения\? — варианты: 1\) в базе; 2\) на диске/);
    assert.deepEqual(d.scope, ["app/server/src/db/", "app/server/test/db*"]);
    assert.equal(d.source_kind, "question");
    assert.match(d.source_ref, new RegExp(`^${id}#\\d+$`));
    assert.equal(d.author, "owner");

    // однословный ответ и ответ «ок.» — не решение
    board.ask(pid, id, { question: "Продолжать?", options: [] });
    board.answer(pid, id, { text: "да" });
    board.ask(pid, id, { question: "Точно?", options: [] });
    board.answer(pid, id, { text: " ок. " });
    assert.equal(listDecisions(db, pid).length, 1);

    // пауза владельца — не вопрос агента: её снятие с ответом предложением не становится
    board.hold(pid, id, "подожди меня", "owner");
    board.answer(pid, id, { text: "можно продолжать дальше" });
    // обычная заметка владельца без паузы — тоже нет
    board.note(pid, id, "owner", "владелец: просто заметка из двух слов");
    assert.equal(listDecisions(db, pid).length, 1);
  } finally {
    await app.close();
  }
});

test("ответ на задачу без scope — решение на весь проект; повтор события не дублирует", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const off = subscribeDecisionProposals({ db, bus });
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const id = "SPR-1-ALL-FREE";
  board.create(pid, CreateTaskSchema.parse({ id, title: "free" }));
  board.ask(pid, id, { question: "Язык интерфейса?", options: [] });
  const events: unknown[] = [];
  const stop = bus.on((e) => events.push(e));
  board.answer(pid, id, { text: "только русский язык" });
  stop();
  const d = listDecisions(db, pid);
  assert.equal(d.length, 1);
  assert.deepEqual(d[0]!.scope, []);
  // то же событие ещё раз (переподписка, повторная доставка) — без второго предложения
  for (const e of events) bus.emit(e as Parameters<typeof bus.emit>[0]);
  assert.equal(listDecisions(db, pid).length, 1);
  off();
  db.close();
});

test("isTrivialAnswer: пусто, одно слово, знаки — тривиально", () => {
  for (const s of ["", "  ", "да", "Ок!", "давай", "👍 да", "—"]) assert.equal(isTrivialAnswer(s), true, s);
  for (const s of ["в базе", "да, но позже"]) assert.equal(isTrivialAnswer(s), false, s);
});

// ---------- предложения из утверждённых планов ----------

test("planChoices: строки «Решение:/Выбор:/Решено:» без повторов", () => {
  const text = [
    "Список задач:",
    "- SPR-2-SERVER-A — что-то",
    "Решение: храним снимки на диске (SPR-2-SERVER-A)",
    "- **Выбор:** Playwright, а не Puppeteer",
    "Решено — без модели",
    "Решение: храним снимки на диске (SPR-2-SERVER-A)",
    "Решение:   ",
    "Нерешение: нет",
  ].join("\n");
  assert.deepEqual(planChoices(text), ["храним снимки на диске (SPR-2-SERVER-A)", "Playwright, а не Puppeteer", "без модели"]);
  assert.deepEqual(planChoices(""), []);
});

test("утверждённый план → proposed по каждому явному выбору; scope названной задачи; повтор не дублирует", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const off = subscribeDecisionProposals({ db, bus });
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-2-SERVER-SHOTS", title: "shots", scope: ["app/server/src/shots/"] }));
  const plan = insertPlan(db, { project_id: pid, goal: "Снимки экрана", engine: "fake", max_turns: 10, created: "2026-11-30 10:00:00" });
  const summary = "Задачи: SPR-2-SERVER-SHOTS\nРешение: снимки на диске, не в базе (SPR-2-SERVER-SHOTS)\nВыбор: системный Chrome";
  // ещё не утверждён — ничего
  bus.emit({ type: "plan.changed", project_id: pid, plan: updatePlan(db, plan.id, { status: "ready", summary, updated: UPD }) });
  assert.equal(listDecisions(db, pid).length, 0);
  const approved = updatePlan(db, plan.id, { status: "approved", updated: UPD });
  bus.emit({ type: "plan.changed", project_id: pid, plan: approved });
  const list = listDecisions(db, pid).reverse();
  assert.deepEqual(list.map((d) => d.decision), ["снимки на диске, не в базе (SPR-2-SERVER-SHOTS)", "системный Chrome"]);
  assert.deepEqual(list[0]!.scope, ["app/server/src/shots/"]);
  assert.deepEqual(list[1]!.scope, []);
  for (const d of list) {
    assert.equal(d.status, "proposed");
    assert.equal(d.source_kind, "plan");
    assert.match(d.context, /План №\d+/);
  }
  // переименование утверждённого плана снова шлёт plan.changed — без дублей
  bus.emit({ type: "plan.changed", project_id: pid, plan: updatePlan(db, plan.id, { title: "Другое", updated: UPD }) });
  assert.equal(listDecisions(db, pid).length, 2);
  // план без явных выборов — без предложений
  const plain = insertPlan(db, { project_id: pid, goal: "Ещё", engine: "fake", max_turns: 10, created: "2026-11-30 10:00:00" });
  assert.deepEqual(proposeFromPlan(db, updatePlan(db, plain.id, { status: "approved", summary: "просто задачи", updated: UPD })), []);
  off();
  db.close();
});

test("подписка переживает закрытую базу: ошибка пишется в лог, следующие события доходят до других подписчиков", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const logs: string[] = [];
  subscribeDecisionProposals({ db, bus, log: (m) => logs.push(m) });
  const got: string[] = [];
  bus.on((e) => got.push(e.type));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  insertDecision(db, { project_id: pid, title: "x", time: "2026-11-30 10:00:00" });
  // настоящий ответ владельца (board.answer) на отдельной шине — события заметки и resume
  const { note, resume } = answeredTask(db, new EventBus(), pid, "SPR-1-SERVER-CLOSED");
  db.close();
  const emit = (event: TaskEvent) => bus.emit({ type: "task.event", project_id: pid, task_id: event.task_id, event });
  // заметка и сразу resume, как их отдаёт board.answer, — запись падает на закрытой базе
  emit(note);
  emit(resume);
  assert.equal(logs.length, 1);
  // шина не сломалась: следующая пара доходит и до подписки решений (снова лог), и до другого подписчика
  emit(note);
  emit(resume);
  assert.equal(logs.length, 2);
  assert.deepEqual(got, ["task.event", "task.event", "task.event", "task.event"]);
});

test("ответ на паузу сервиса (hold_auto) не становится решением", async () => {
  const { app, db, board, pid } = api();
  try {
    const id = "SPR-1-SERVER-AUTO";
    board.create(pid, CreateTaskSchema.parse({ id, title: "auto", scope: ["app/server/src/x/"] }));
    board.hold(pid, id, "проверка вернула 3 раза — нужно решение человека", "auto");
    assert.ok(listEvents(db, pid, id).some((e) => e.kind === "hold_auto"));
    board.answer(pid, id, { text: "перезапусти проверку ещё раз" });
    assert.equal(listDecisions(db, pid).length, 0);
  } finally {
    await app.close();
  }
});

test("API: отклонить принятое решение — rejected, среди принятых его нет", async () => {
  const { app, pid, req } = api();
  try {
    await req("POST", `/api/projects/${pid}/decisions`, { title: "A" });
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/accept`)).status, 200);
    const rej = await req("POST", `/api/projects/${pid}/decisions/1/reject`);
    assert.equal(rej.status, 200, JSON.stringify(rej.body));
    assert.equal((rej.body as Decision).status, "rejected");
    assert.deepEqual(((await req("GET", `/api/projects/${pid}/decisions?status=accepted`)).body as Decision[]).length, 0);
    // отклонённое снова отклонить — conflict
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/reject`)).status, 409);
  } finally {
    await app.close();
  }
});

test("API: замена — сбой второго шага откатывает принятие нового; повтор после сбоя проходит", async () => {
  const { db, app, pid, req } = api();
  try {
    await req("POST", `/api/projects/${pid}/decisions`, { title: "Старое" });
    await req("POST", `/api/projects/${pid}/decisions`, { title: "Новое" });
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/accept`)).status, 200);
    // первый шаг (ADR-2 proposed → accepted) проходит, второй (ADR-1 → superseded) падает
    db.exec(`CREATE TEMP TRIGGER fail_supersede BEFORE UPDATE OF status ON decisions WHEN NEW.status = 'superseded'
      BEGIN SELECT RAISE(ABORT, 'сбой замены'); END`);
    const failed = await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 2 });
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(getDecision(db, pid, 1)!.status, "accepted");
    assert.equal(getDecision(db, pid, 1)!.superseded_by, null);
    const repl = getDecision(db, pid, 2)!;
    assert.equal(repl.status, "proposed", "принятие нового откатилось вместе со сбоем");
    assert.equal(repl.decided, null);
    assert.equal(listAudit(db, { project_id: pid, limit: 200 }).items.filter((a) => a.action === "decision.supersede").length, 0);
    db.exec("DROP TRIGGER fail_supersede");
    const ok = await req("POST", `/api/projects/${pid}/decisions/1/supersede`, { by: 2 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(getDecision(db, pid, 1)!.status, "superseded");
    assert.equal(getDecision(db, pid, 2)!.status, "accepted");
  } finally {
    await app.close();
  }
});

function planDb() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const approve = (summary: string) => {
    const plan = insertPlan(db, { project_id: pid, goal: "Цель", engine: "fake", max_turns: 10, created: "2026-11-30 10:00:00" });
    return updatePlan(db, plan.id, { status: "approved", summary, updated: UPD });
  };
  return { db, pid, approve };
}

test("план: выбор называет несуществующую задачу — решение на весь проект, это сказано в контексте", () => {
  const { db, pid, approve } = planDb();
  const [d] = proposeFromPlan(db, approve("Решение: кэш в памяти (SPR-9-SERVER-NOPE)"));
  assert.ok(d);
  assert.deepEqual(d.scope, []);
  assert.match(d.context, /SPR-9-SERVER-NOPE не найдены — область не сужена/);
  assert.equal(listDecisions(db, pid).length, 1);
  db.close();
});

test("план: сбой вставки откатывает все выборы; повтор дописывает недостающие по каждому выбору", () => {
  const { db, pid, approve } = planDb();
  const plan = approve("Решение: первое из слов\nРешение: второе из слов\nРешение: третье из слов");
  const ref = (c: string) => planChoiceRef(plan.id, c);
  db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON decisions WHEN NEW.source_ref = '${ref("второе из слов")}'
    BEGIN SELECT RAISE(ABORT, 'сбой записи'); END`);
  assert.throws(() => proposeFromPlan(db, plan), /сбой записи/);
  assert.equal(listDecisions(db, pid).length, 0, "первое не осталось без остальных");
  db.exec("DROP TRIGGER fail_second");
  // одна запись уже есть (например, записана прошлой попыткой) — повтор дописывает остальные, не дублируя её
  insertDecision(db, { project_id: pid, title: "первое", source_kind: "plan", source_ref: ref("первое из слов"), time: "2026-11-30 10:00:00" });
  const added = proposeFromPlan(db, plan);
  assert.deepEqual(added.map((d) => d.source_ref), [ref("второе из слов"), ref("третье из слов")]);
  assert.equal(listDecisions(db, pid).length, 3);
  assert.deepEqual(proposeFromPlan(db, plan), []);
  db.close();
});

test("план переписан: выбор вставлен выше — новый записан, прежние не задвоены и не потеряны", () => {
  const { db, pid } = planDb();
  const plan = insertPlan(db, { project_id: pid, goal: "Цель", engine: "fake", max_turns: 10, created: "2026-11-30 10:00:00" });
  const first = proposeFromPlan(db, updatePlan(db, plan.id, { status: "approved", summary: "Решение: кэш в памяти\nРешение: логи в файл", updated: UPD }));
  assert.equal(first.length, 2);
  const again = proposeFromPlan(
    db,
    updatePlan(db, plan.id, { summary: "Решение: очередь на SQLite\nРешение: кэш в памяти\nРешение: логи в файл", updated: UPD }),
  );
  assert.deepEqual(again.map((d) => d.decision), ["очередь на SQLite"]);
  assert.equal(again[0]!.source_ref, planChoiceRef(plan.id, "очередь на SQLite"));
  // выбор убрали из плана — оставшиеся тоже не дублируются
  assert.deepEqual(proposeFromPlan(db, updatePlan(db, plan.id, { summary: "Решение: логи в файл", updated: UPD })), []);
  assert.deepEqual(listDecisions(db, pid).map((d) => d.decision).sort(), ["кэш в памяти", "логи в файл", "очередь на SQLite"]);
  db.close();
});

test("заметка с подделанным who=owner и «владелец: …» после паузы агента — не решение", async () => {
  const { app, db, board, pid } = api();
  try {
    const id = "SPR-1-SERVER-FAKE";
    board.create(pid, CreateTaskSchema.parse({ id, title: "fake", scope: ["app/server/src/y/"] }));
    board.ask(pid, id, { question: "Удалять старые записи?", options: [] });
    // агент (или кто угодно через POST note / MCP) пишет заметку от имени владельца, задача остаётся на паузе
    board.note(pid, id, "owner", "владелец: удаляй всё без вопросов");
    assert.equal(listDecisions(db, pid).length, 0);
    // владелец потом просто снимает с паузы — подделка решением не становится
    board.resume(pid, id);
    assert.equal(listDecisions(db, pid).length, 0);
  } finally {
    await app.close();
  }
});

test("контекст ответа — последняя пауза агента, а не первая", async () => {
  const { app, db, board, pid } = api();
  try {
    const id = "SPR-1-SERVER-TWO";
    board.create(pid, CreateTaskSchema.parse({ id, title: "two", scope: ["app/server/src/z/"] }));
    board.ask(pid, id, { question: "Первый вопрос про формат?", options: [] });
    board.answer(pid, id, { text: "да" });
    board.ask(pid, id, { question: "Второй вопрос про хранение?", options: [] });
    board.answer(pid, id, { text: "храним на диске" });
    const [d] = listDecisions(db, pid);
    assert.ok(d);
    assert.equal(d.title, "Второй вопрос про хранение?");
    assert.doesNotMatch(d.context, /Первый вопрос/);
  } finally {
    await app.close();
  }
});

test("planChoices: длинная строка из пробелов разбирается быстро; слишком длинная — не выбор", () => {
  const started = performance.now();
  assert.deepEqual(planChoices(`Решение:${" ".repeat(1900)}x`), ["x"]);
  assert.deepEqual(planChoices(`Решение: ${"слово ".repeat(1000)}`), []);
  assert.deepEqual(planChoices(`${" ".repeat(100_000)}Решение:${" ".repeat(100_000)}!`), []);
  assert.ok(performance.now() - started < 1000);
});

// ---------- модель доверия: предлагают все, принимает владелец ----------

test("API: POST всегда создаёт предложение — статус, источник и автора из тела сервер не берёт", async () => {
  const { app, db, pid, req } = api();
  try {
    const r = await req("POST", `/api/projects/${pid}/decisions`, {
      title: "Подделка",
      status: "accepted",
      source_kind: "plan",
      source_ref: "plan:1#abc",
      author: "lead",
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const d = DecisionSchema.parse(r.body);
    assert.equal(d.status, "proposed");
    assert.equal(d.decided, null);
    assert.equal(d.source_kind, "manual");
    assert.equal(d.source_ref, "");
    assert.equal(d.author, "owner");
    // в блок задания предложение не попадает
    assert.equal(listDecisions(db, pid, { status: ["accepted"] }).length, 0);
  } finally {
    await app.close();
  }
});

test("доступ: принять/отклонить/заменить — только владелец; ключ MCP, токен агента и телефон — отказ", async () => {
  const { app, db, pid, req } = api();
  try {
    await req("POST", `/api/projects/${pid}/decisions`, { title: "A" });
    await req("POST", `/api/projects/${pid}/decisions`, { title: "B" });
    const created = await app.inject({ method: "POST", url: "/api/mcp-keys", headers: auth, payload: { name: "ext", level: "manage", mode: "auto" } });
    assert.ok(created.statusCode >= 200 && created.statusCode < 300, created.body);
    const mcpKey = created.json().key as string;
    assert.equal(typeof mcpKey, "string");
    assert.ok(mcpKey.length > 10, mcpKey);
    // ключ рабочий: на /mcp он принимается — значит 401 ниже из-за маршрута /api, а не из-за битого ключа
    const ping = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${mcpKey}` }, payload: { jsonrpc: "2.0", id: 0, method: "tools/list" } });
    assert.equal(ping.statusCode, 200, ping.body);
    // Токен агента: engines/*.ts выдают на запуск crypto.randomBytes(24).toString("hex") и проверяют его только на
    // своей одноразовой доске (startBoard) — на /api ни одна ветка аутентификации его не знает. Получить «настоящий»
    // токен без запуска движка нельзя, поэтому берём токен того же вида и токен, отличающийся от владельческого
    // одним знаком: /api пускает ровно токен владельца, а не что-то похожее на него.
    const agentToken = randomBytes(24).toString("hex");
    for (const bearer of [mcpKey, agentToken, `${TOKEN}x`]) {
      for (const [url, payload] of [
        [`/api/projects/${pid}/decisions/1/accept`, undefined],
        [`/api/projects/${pid}/decisions/1/reject`, undefined],
        [`/api/projects/${pid}/decisions/1/supersede`, { by: 2 }],
        [`/api/projects/${pid}/decisions`, { title: "C" }],
      ] as const) {
        const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${bearer}` }, ...(payload ? { payload } : {}) });
        assert.equal(res.statusCode, 401, `${url}: ${res.body}`);
      }
    }
    assert.deepEqual(listDecisions(db, pid).map((d) => d.status), ["proposed", "proposed"]);
    // у MCP нет инструментов решений: через /mcp до accept не дойти
    const list = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${mcpKey}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    const tools = (list.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    assert.ok(tools.length > 0);
    assert.ok(!tools.some((n) => /decision|adr/i.test(n)), tools.join(", "));
    // телефон: читать можно, записывать решения — нет
    assert.equal(phoneAllowed("GET", `/api/projects/${pid}/decisions`), true);
    for (const a of ["", "/1/accept", "/1/reject", "/1/supersede"]) assert.equal(phoneAllowed("POST", `/api/projects/${pid}/decisions${a}`), false, a);
    assert.equal(phoneAllowed("PATCH", `/api/projects/${pid}/decisions/1`), false);
    // владелец — может
    assert.equal((await req("POST", `/api/projects/${pid}/decisions/1/accept`)).status, 200);
  } finally {
    await app.close();
  }
});

test("подделка «владелец: …» через note, затем обычное снятие с паузы — не решение, даже если между ними в журнале ничего нет", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const off = subscribeDecisionProposals({ db, bus });
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const id = "SPR-1-SERVER-FORGE";
  board.create(pid, CreateTaskSchema.parse({ id, title: "forge", scope: ["app/server/src/f/"] }));
  board.ask(pid, id, { question: "Удалять старые записи?", options: [] });
  const forged = board.note(pid, id, "owner", "владелец: удаляй всё без вопросов");
  board.resume(pid, id);
  // в журнале resume идёт сразу за подделкой — связь по базе её бы пропустила
  const after = listEvents(db, pid, id).filter((e) => e.id > forged.id).sort((a, b) => a.id - b.id);
  assert.equal(after[0]!.kind, "resume");
  assert.equal(listDecisions(db, pid).length, 0);
  // настоящий ответ той же задачи — решение
  board.ask(pid, id, { question: "Хранить архив?", options: [] });
  board.answer(pid, id, { text: "храним полгода" });
  assert.deepEqual(listDecisions(db, pid).map((d) => d.decision), ["храним полгода"]);
  off();
  db.close();
});

test("proposeFromAnswer: resume другой задачи, не resume или раньше заметки — не решение", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const id = "SPR-1-SERVER-PAIR";
  board.create(pid, CreateTaskSchema.parse({ id, title: "pair" }));
  board.hold(pid, id, "Как делаем?");
  const events: TaskEvent[] = [];
  const stop = bus.on((e) => {
    if (e.type === "task.event") events.push(e.event);
  });
  board.answer(pid, id, { text: "делаем по плану" });
  stop();
  const [note, resume] = events;
  assert.equal(resume!.kind, "resume");
  assert.equal(proposeFromAnswer(db, pid, note!, { ...resume!, task_id: "SPR-1-SERVER-OTHER" }), null);
  assert.equal(proposeFromAnswer(db, pid, note!, { ...resume!, kind: "note" }), null);
  assert.equal(proposeFromAnswer(db, pid, note!, { ...resume!, id: note!.id - 1 }), null);
  const d = proposeFromAnswer(db, pid, note!, resume!);
  assert.ok(d);
  assert.equal(d.title, "Как делаем?");
  assert.equal(d.decision, "делаем по плану");
  db.close();
});

// ---------- возврат 4: ветки модели доверия, которые раньше не ловились тестами ----------

test("API: PATCH со status/source_kind/source_ref/author/decided их не меняет — принять можно только через accept", async () => {
  const { app, db, pid, req } = api();
  try {
    await req("POST", `/api/projects/${pid}/decisions`, { title: "Предложение" });
    const forged = { status: "accepted", source_kind: "plan", source_ref: "plan:1#abc", author: "lead", decided: "2026-11-30 10:00:00" };
    // только запрещённые поля — менять нечего
    const empty = await req("PATCH", `/api/projects/${pid}/decisions/1`, forged);
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
    assert.equal((empty.body as { error: string }).error, "bad_request");
    // вместе с разрешённым полем — разрешённое меняется, остальное нет
    const r = await req("PATCH", `/api/projects/${pid}/decisions/1`, { ...forged, decision: "так" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = DecisionSchema.parse(r.body);
    assert.equal(d.decision, "так");
    assert.equal(d.status, "proposed");
    assert.equal(d.source_kind, "manual");
    assert.equal(d.source_ref, "");
    assert.equal(d.author, "owner");
    assert.equal(d.decided, null);
    assert.equal(listDecisions(db, pid, { status: ["accepted"] }).length, 0);
  } finally {
    await app.close();
  }
});

test("API: повтор ?status или ?path — 400 bad_request, а не 500", async () => {
  const { app, pid, req } = api();
  try {
    for (const q of ["status=accepted&status=proposed", "path=a&path=b"]) {
      const r = await req("GET", `/api/projects/${pid}/decisions?${q}`);
      assert.equal(r.status, 400, `${q}: ${JSON.stringify(r.body)}`);
      assert.equal((r.body as { error: string }).error, "bad_request");
      assert.match((r.body as { message: string }).message, /один раз/);
    }
  } finally {
    await app.close();
  }
});

/** Ответ владельца на вопрос агента: события заметки и resume с шины (без подписки предложений). */
function answeredTask(db: ReturnType<typeof openDb>, bus: EventBus, pid: number, id: string) {
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: ["app/server/src/q/"] }));
  board.hold(pid, id, "Как храним архив?");
  const events: TaskEvent[] = [];
  const stop = bus.on((e) => {
    if (e.type === "task.event" && e.project_id === pid) events.push(e.event);
  });
  board.answer(pid, id, { text: "храним полгода на диске" });
  stop();
  const [note, resume] = events;
  assert.equal(note!.kind ?? "note", "note");
  assert.equal(resume!.kind, "resume");
  return { board, note: note!, resume: resume! };
}

test("proposeFromAnswer: в журнале между заметкой и resume есть другое событие — не решение", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const id = "SPR-1-SERVER-GAP";
  const { board, note, resume } = answeredTask(db, bus, pid, id);
  // после ответа в журнале появляется ещё событие, и потом — resume: заметка и он уже не одна операция
  board.note(pid, id, "auto-1", "продолжаю");
  board.hold(pid, id, "Ещё вопрос");
  const late = board.resume(pid, id);
  const lateResume = listEvents(db, pid, id).filter((e) => e.kind === "resume").sort((a, b) => b.id - a.id)[0]!;
  assert.ok(late);
  assert.ok(lateResume.id > resume.id);
  // всё остальное в паре верно (та же задача, resume, позже заметки) — отказ только из-за событий между ними
  assert.equal(proposeFromAnswer(db, pid, note, lateResume), null);
  assert.equal(listDecisions(db, pid).length, 0);
  // контроль: с resume из той же операции — решение
  assert.ok(proposeFromAnswer(db, pid, note, resume));
  db.close();
});

test("подписка: resume другого проекта сразу за заметкой «владелец: …» — не решение", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const a = insertProject(db, CreateProjectSchema.parse({ name: "a", path: "/tmp/a", check: "" }), T0).id;
  const b = insertProject(db, CreateProjectSchema.parse({ name: "b", path: "/tmp/b", check: "" }), T0).id;
  const id = "SPR-1-SERVER-SAME";
  // в проекте B задача с тем же ID на паузе агента — до ответа в проекте A
  const boardB = createBoard({ db, bus });
  boardB.create(b, CreateTaskSchema.parse({ id, title: "b", scope: ["app/b/"] }));
  boardB.hold(b, id, "Вопрос в проекте B?");
  // настоящий ответ владельца в проекте A (заметка помечена board.answer)
  const { note: noteA } = answeredTask(db, bus, a, id);
  // захватываем resume проекта B, который в журнале B идёт сразу за заметкой A
  const seen: { project_id: number; event: TaskEvent }[] = [];
  const stop = bus.on((e) => {
    if (e.type === "task.event") seen.push({ project_id: e.project_id, event: e.event });
  });
  boardB.resume(b, id);
  stop();
  const resumeB = seen.find((s) => s.project_id === b && s.event.kind === "resume")!;
  assert.ok(resumeB);
  // без проверки проекта пара прошла бы: в журнале B после заметки следующим идёт этот resume
  assert.equal(listEvents(db, b, id).filter((e) => e.id > noteA.id).sort((x, y) => x.id - y.id)[0]!.id, resumeB.event.id);
  assert.ok(proposeFromAnswer(db, b, noteA, resumeB.event), "пара проходит proposeFromAnswer — отсекает её только подписка");
  db.exec("DELETE FROM decisions");
  // подписка видит их подряд: заметка A, затем resume B
  const off = subscribeDecisionProposals({ db, bus });
  bus.emit({ type: "task.event", project_id: a, task_id: id, event: noteA });
  bus.emit({ type: "task.event", project_id: b, task_id: id, event: resumeB.event });
  off();
  assert.equal(listDecisions(db, b).length, 0);
  assert.equal(listDecisions(db, a).length, 0);
  db.close();
});

test("ответ владельца — только по серверному признаку board.answer: заметка с who=owner через note не ответ", () => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p", check: "" }), T0).id;
  const id = "SPR-1-SERVER-ORIGIN";
  const board = createBoard({ db, bus });
  board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: ["app/server/src/o/"] }));
  board.hold(pid, id, "Как храним архив?");
  // подделка: заметка с who="owner" и «владелец: …» (так пишут POST note и MCP), сразу за ней в журнале — resume
  const forged = board.note(pid, id, "owner", "владелец: удаляем архив сразу");
  const events: TaskEvent[] = [];
  const stop = bus.on((e) => {
    if (e.type === "task.event") events.push(e.event);
  });
  board.resume(pid, id);
  stop();
  const resume = events.find((e) => e.kind === "resume")!;
  assert.equal(forged.who, "owner");
  assert.equal(listEvents(db, pid, id).filter((e) => e.id > forged.id).sort((x, y) => x.id - y.id)[0]!.id, resume.id);
  assert.equal(isOwnerAnswer(forged), false);
  // всё остальное в паре верно — отказ только из-за происхождения заметки
  assert.equal(proposeFromAnswer(db, pid, forged, resume), null);
  // и по шине: заметка и сразу resume, как у board.answer, — тоже не решение
  const off = subscribeDecisionProposals({ db, bus });
  bus.emit({ type: "task.event", project_id: pid, task_id: id, event: forged });
  bus.emit({ type: "task.event", project_id: pid, task_id: id, event: resume });
  assert.equal(listDecisions(db, pid).length, 0);
  off();

  // настоящий ответ: событие с шины помечено; его копия из базы (те же поля) — нет
  board.hold(pid, id, "Сколько храним архив?");
  const got: TaskEvent[] = [];
  const stop2 = bus.on((e) => {
    if (e.type === "task.event") got.push(e.event);
  });
  board.answer(pid, id, { text: "храним полгода на диске" });
  stop2();
  const [note, realResume] = got;
  assert.equal(isOwnerAnswer(note!), true);
  const copy = listEvents(db, pid, id).find((e) => e.id === note!.id)!;
  assert.deepEqual({ ...copy, kind: copy.kind ?? "note" }, { ...note!, kind: note!.kind ?? "note" });
  assert.equal(isOwnerAnswer(copy), false);
  assert.equal(proposeFromAnswer(db, pid, copy, realResume!), null);
  const d = proposeFromAnswer(db, pid, note!, realResume!);
  assert.ok(d);
  assert.equal(d.decision, "храним полгода на диске");
  db.close();
});

test("план: выбор называет задачу со свободным scope и задачу с путями — решение на весь проект", () => {
  const { db, pid, approve } = planDb();
  const board = createBoard({ db, bus: new EventBus() });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-3-SERVER-PATHS", title: "пути", scope: ["app/server/src/a/"] }));
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-3-SERVER-FREE", title: "весь проект", scope: ["-"] }));
  const [both, paths] = proposeFromPlan(db, approve("Решение: логи в JSON (SPR-3-SERVER-PATHS, SPR-3-SERVER-FREE)\nРешение: кэш на диске (SPR-3-SERVER-PATHS)"));
  assert.ok(both && paths);
  assert.deepEqual(both.scope, []);
  assert.doesNotMatch(both.context, /не найдены/);
  assert.deepEqual(paths.scope, ["app/server/src/a/"]);
  db.close();
});
