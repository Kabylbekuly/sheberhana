import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "@sheberhana/shared";
import { mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { epicSummary, groupEpics } from "./epic.tsx";

afterEach(() => {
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
  expect(s).toMatchObject({ total: 4, merged: 1, work: 1, hold: 1, waiting: 1, review: 0, cost: 3, column: "work" });

  const merged = [task({ status: "done", merged: "a" }), task({ status: "old" })];
  expect(epicSummary(merged).column).toBe("done");
  expect(epicSummary(merged).merged).toBe(2);

  // готова, но не влита — не «влито» и не «Готово»
  expect(epicSummary([task({ status: "done", merged: "a" }), task({ status: "done" })])).toMatchObject({ merged: 1, column: "new" });
  // пауза колонку не меняет, только пометка
  expect(epicSummary([task({ status: "hold" }), task({ status: "review" })])).toMatchObject({ hold: 1, review: 1, column: "new" });
  expect(epicSummary([]).column).toBe("new");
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
  expect(counts.textContent).toContain("в работе 1");
  expect(counts.textContent).toContain("на паузе 1");
  expect(counts.textContent).toContain("ждут 1");
  expect(within(card).getByText("$3.50")).toBeTruthy();
  // одиночная задача — как раньше
  const single = document.querySelector('[data-task="SPR-1-WEB-Z"]') as HTMLElement;
  expect(single.closest("[data-status]")?.getAttribute("data-status")).toBe("new");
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
