import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "@sheberhana/shared";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { setLanguageForTests } from "@/i18n";
import { epicSummary, groupEpics } from "./epic.tsx";

afterEach(async () => {
  await setLanguageForTests("ru");
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const P = "SPR-1-WEB-P";
const kid = (n: number, over: Partial<Task>) => task({ id: `${P}_${n}`, title: `Дочерняя ${n}`, parent_id: P, ...over });
const TASKS = [
  task({ id: P, title: "Родитель", status: "new", children: { total: 4, done: 1 }, cost: 0.5 }),
  kid(2, { status: "done", merged: "abc", cost: 1 }),
  kid(3, { status: "work", owner: "auto-2", cost: 2 }),
  kid(4, { status: "hold", hold_reason: "ждёт ответа" }),
  kid(5, { status: "new" }),
  task({ id: "SPR-1-WEB-Z", title: "Одиночная", status: "new" }),
];

function api(tasks = TASKS) {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1/tasks": tasks,
    "GET /api/projects/1/runners": [],
  });
}

// ---------- правило ----------

test("epicSummary: в работе → «В работе», все влиты → «Готово», иначе очередь", () => {
  const s = epicSummary(TASKS.slice(1, 5));
  expect(s).toMatchObject({
    total: 4,
    merged: 1,
    work: 1,
    hold: 1,
    ready: 1,
    blocked: 0,
    waiting: 1,
    blocker: null,
    review: 0,
    cost: 3,
    column: "work",
  });

  const merged = [task({ status: "done", merged: "a" }), task({ status: "old" })];
  expect(epicSummary(merged).column).toBe("done");
  expect(epicSummary(merged).merged).toBe(2);

  // готова, но не влита — не «влито» и не «Готово»
  expect(epicSummary([task({ status: "done", merged: "a" }), task({ status: "done" })])).toMatchObject({ merged: 1, column: "new" });
  // пауза колонку не меняет, только пометка
  expect(epicSummary([task({ status: "hold" }), task({ status: "review" })])).toMatchObject({ hold: 1, review: 1, column: "new" });
  expect(epicSummary([]).column).toBe("new");
});

test("epicSummary: параллельные, готовые, ждущие других и главный блокер", () => {
  const id = (name: string) => `SPR-77-WEB-${name}`;
  const sub = (name: string, over: Partial<Task>) => task({ id: id(name), title: name, parent_id: P, ...over });
  const children = [
    sub("A", { status: "work" }),
    sub("B", { status: "work" }),
    sub("D", { status: "done", merged: `parent:${P}` }),
    sub("C", { status: "new", depends_on: [id("D")] }),
    sub("G", { status: "hold" }),
    sub("E", { status: "new", depends_on: [id("G")] }),
    sub("F", { status: "new", depends_on: [id("G"), id("G")] }),
  ];
  expect(epicSummary(children)).toMatchObject({
    total: 7,
    merged: 1,
    work: 2,
    hold: 1,
    ready: 1,
    blocked: 2,
    waiting: 3,
    blocker: { id: id("G"), count: 2 },
    column: "work",
  });

  // draft с невыполненной зависимостью — blocked; draft без зависимостей — не ready и не blocked
  const withDrafts = [
    sub("G", { status: "hold" }),
    sub("H", { status: "draft", depends_on: [id("G")] }),
    sub("I", { status: "draft" }),
  ];
  expect(epicSummary(withDrafts)).toMatchObject({
    ready: 0,
    blocked: 1,
    waiting: 2,
    blocker: { id: id("G"), count: 1 },
  });

  // имена из прототипа не считаются существующими зависимостями
  const withProto = [sub("K", { status: "new", depends_on: ["constructor", "toString", "__proto__"] })];
  expect(epicSummary(withProto)).toMatchObject({ ready: 1, blocked: 0, blocker: null });
});

test("epicSummary: зависимость вне подзадач ищется в all; отсутствующая или чужого проекта — выполнена", () => {
  const extWork = task({ id: "SPR-1-API-EXT", status: "work" });
  const extDoneUnmerged = task({ id: "SPR-1-API-UNMERGED", status: "done" });
  const extOld = task({ id: "SPR-1-API-OLD", status: "old" });
  const otherProject = task({ id: "SPR-1-API-OTHER", project_id: 2, status: "work" });
  const children = [
    kid(1, { status: "new", depends_on: [extWork.id] }),
    kid(2, { status: "new", depends_on: [extWork.id] }),
    kid(3, { status: "new", depends_on: [extDoneUnmerged.id] }),
    kid(4, { status: "new", depends_on: ["SPR-1-API-MISSING"] }),
    kid(5, { status: "new", depends_on: [extOld.id] }),
    kid(6, { status: "new", depends_on: [otherProject.id] }),
  ];
  const all = [extWork, extDoneUnmerged, extOld, otherProject, ...children];
  expect(epicSummary(children, all)).toMatchObject({
    ready: 3,
    blocked: 3,
    waiting: 6,
    blocker: { id: extWork.id, count: 2 },
  });

  // без второго аргумента внешние зависимости отсутствуют и считаются выполненными
  expect(epicSummary(children)).toMatchObject({
    ready: 6,
    blocked: 0,
    waiting: 6,
    blocker: null,
  });
});

test("groupEpics: подзадачи прячутся в родителя, родитель — в колонке по правилу, расход суммой", () => {
  const { cards, epics } = groupEpics(TASKS, TASKS);
  expect(cards.map((t) => t.id)).toEqual([P, "SPR-1-WEB-Z"]);
  expect(cards[0]).toMatchObject({ status: "work", cost: 3.5 });
  expect(epics.get(`1/${P}`)?.children.map((t) => t.id)).toEqual([`${P}_2`, `${P}_3`, `${P}_4`, `${P}_5`]);

  // фильтр пропустил только подзадачу — на доске всё равно родитель
  expect(groupEpics(TASKS, [TASKS[3]!]).cards.map((t) => t.id)).toEqual([P]);
  // родителя нет в списке — подзадача остаётся карточкой
  const orphan = task({ id: "SPR-1-WEB-Q_2", parent_id: "SPR-1-WEB-Q" });
  expect(groupEpics([orphan], [orphan]).cards).toEqual([orphan]);
  // имя из прототипа не притворяется родителем
  const proto = task({ id: "SPR-1-WEB-R_2", parent_id: "constructor" as Task["id"] });
  expect(groupEpics([proto], [proto]).cards).toEqual([proto]);
});

// ---------- доска ----------

test("доска: одна карточка родителя в «В работе» с «влито 1 из 4», пометкой паузы и расходом", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Родитель");
  expect(screen.queryByText("Дочерняя 3")).toBeNull();
  expect(document.querySelector(`[data-task="${P}_3"]`)).toBeNull();
  const card = document.querySelector(`[data-task="${P}"]`) as HTMLElement;
  expect(card.closest("[data-status]")?.getAttribute("data-status")).toBe("work");
  expect(card.getAttribute("data-paused")).toBe("true");
  expect(within(card).getByText("влито 1 из 4")).toBeTruthy();
  expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  const counts = within(card).getByRole("list", { name: "Подзадачи по статусам" });
  expect(counts.textContent).toContain("идут параллельно 1");
  expect(counts.textContent).toContain("на паузе 1");
  expect(counts.textContent).toContain("готовы 1");
  expect(within(card).getByText("$3.50")).toBeTruthy();
  // одиночная задача — как раньше
  const single = document.querySelector('[data-task="SPR-1-WEB-Z"]') as HTMLElement;
  expect(single.closest("[data-status]")?.getAttribute("data-status")).toBe("new");
});

test("доска: карточка большой задачи показывает «идут параллельно 2», «готовы 1», «ждут других 2» и «держит G»", async () => {
  const id = (name: string) => `SPR-77-WEB-${name}`;
  const sub = (name: string, over: Partial<Task>) => task({ id: id(name), title: name, parent_id: P, ...over });
  const flowTasks = [
    task({ id: P, title: "Большая задача", status: "new" }),
    sub("A", { status: "work", owner: "auto-1" }),
    sub("B", { status: "work", owner: "auto-2" }),
    sub("D", { status: "done", merged: `parent:${P}` }),
    sub("C", { status: "new", depends_on: [id("D")] }),
    sub("G", { status: "hold", hold_reason: "ждёт ответа" }),
    sub("E", { status: "new", depends_on: [id("G")] }),
    sub("F", { status: "new", depends_on: [id("G")] }),
  ];
  api(flowTasks);
  renderAt("/p/1");
  await screen.findByText("Большая задача");
  const card = document.querySelector(`[data-task="${P}"]`) as HTMLElement;
  const counts = within(card).getByRole("list", { name: "Подзадачи по статусам" });
  expect(counts.querySelector('[data-count="work"]')?.textContent).toBe("идут параллельно 2");
  expect(counts.querySelector('[data-count="hold"]')?.textContent).toBe("на паузе 1");
  expect(counts.querySelector('[data-count="ready"]')?.textContent).toBe("готовы 1");
  expect(counts.querySelector('[data-count="blocked"]')?.textContent).toBe("ждут других 2");
  const blocker = counts.querySelector('[data-count="blocker"]');
  expect(blocker?.textContent).toBe(`держит ${id("G")}`);
  expect(blocker?.getAttribute("title")).toBe("ждут 2 подзадач");

  // английский перевод счётчиков
  cleanup();
  await setLanguageForTests("en");
  renderAt("/p/1");
  await screen.findByText("Большая задача");
  const cardEn = document.querySelector(`[data-task="${P}"]`) as HTMLElement;
  const countsEn = within(cardEn).getByRole("list", { name: "Subtasks by status" });
  expect(countsEn.querySelector('[data-count="work"]')?.textContent).toBe("in parallel 2");
  expect(countsEn.querySelector('[data-count="ready"]')?.textContent).toBe("ready 1");
  expect(countsEn.querySelector('[data-count="blocked"]')?.textContent).toBe("waiting on others 2");
  const blockerEn = countsEn.querySelector('[data-count="blocker"]');
  expect(blockerEn?.textContent).toBe(`blocked by ${id("G")}`);
  expect(blockerEn?.getAttribute("title")).toBe("2 subtasks waiting");
});

test("карточка раскрывается: подзадачи со статусом, исполнителем и ссылкой; свёрнутость переживает перезагрузку", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1");
  await screen.findByText("Родитель");
  await user.click(screen.getByRole("button", { name: `Показать подзадачи ${P}` }));
  const list = screen.getByRole("list", { name: `Подзадачи ${P}` });
  expect(within(list).getAllByRole("listitem")).toHaveLength(4);
  const row = list.querySelector(`[data-subtask="${P}_3"]`) as HTMLElement;
  expect(within(row).getByRole("link", { name: "Дочерняя 3" }).getAttribute("href")).toBe(`/p/1/tasks/${P}_3`);
  expect(within(row).getByText("auto-2")).toBeTruthy();
  expect(within(row).getByText("В работе")).toBeTruthy();

  cleanup();
  renderAt("/p/1");
  await screen.findByText("Родитель");
  expect(screen.getByRole("list", { name: `Подзадачи ${P}` })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: `Свернуть подзадачи ${P}` }));
  expect(screen.queryByRole("list", { name: `Подзадачи ${P}` })).toBeNull();

  cleanup();
  renderAt("/p/1");
  await screen.findByText("Родитель");
  expect(screen.queryByRole("list", { name: `Подзадачи ${P}` })).toBeNull();
});

test("«Плоско»: все задачи отдельно, у родителя «1/4», у подзадачи id родителя; выбор запоминается", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1");
  await screen.findByText("Родитель");
  const flat = screen.getByRole("button", { name: "Плоско" });
  expect(flat.getAttribute("aria-pressed")).toBe("false");
  await user.click(flat);
  expect(await screen.findByText("Дочерняя 3")).toBeTruthy();
  const parent = document.querySelector(`[data-task="${P}"]`) as HTMLElement;
  expect(parent.hasAttribute("data-epic")).toBe(false);
  expect(within(parent).getByTitle("Подзадач сделано: 1 из 4").textContent).toBe("1/4");
  const child = document.querySelector(`[data-task="${P}_2"]`) as HTMLElement;
  expect(child.querySelector("[data-parent]")?.textContent).toContain(P);
  expect(JSON.parse(localStorage.getItem("sheberhana.board.view")!)).toMatchObject({ flat: true });

  cleanup();
  renderAt("/p/1");
  await screen.findByText("Дочерняя 3");
  expect(screen.getByRole("button", { name: "Плоско" }).getAttribute("aria-pressed")).toBe("true");
});
