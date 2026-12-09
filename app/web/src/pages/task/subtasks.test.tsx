import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TaskDetail } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, run, task } from "../../test/fixtures.ts";
import { nextSubtaskId } from "./Subtasks.tsx";

const ID = "SPR-1-WEB-ADD_X";
const API = `/api/projects/1/tasks/${ID}`;
const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const sub = (n: number, status: "new" | "work" | "done" | "draft", title: string) =>
  task({ id: `${ID}_${n}`, title, status, parent_id: ID });

const SUBS = [task({ ...sub(2, "done", "Первая"), merged: "abc" }), sub(3, "work", "Вторая"), sub(4, "new", "Третья")];

test("рой: дорожки, контракт, сборка, минуты и итог из API", async () => {
  const items = [
    task({ ...sub(2, "done", "Общие типы"), owner: "dev-1", merged: "abc" }),
    task({ ...sub(3, "done", "Экран"), owner: "dev-2", depends_on: [`${ID}_2`] }),
    task({ ...sub(4, "new", "Соединить"), id: `${ID}_ASSEMBLE`, depends_on: [`${ID}_2`, `${ID}_3`] }),
  ];
  api({
    [`GET ${API}`]: detail({ swarm: { plan_id: 1, parallel: 4, started: "2026-11-20 10:00:00", finished: null, wall_seconds: 540, agent_seconds: 2460, runs: 2, subtasks_total: 3, subtasks_merged: 1 } }),
    [`GET /api/projects/1/tasks?parent=${ID}`]: items,
    ...Object.fromEntries(items.map((t) => [`GET /api/projects/1/runs?task=${t.id}`, [{ run: run({ task_id: t.id, seconds: 120, finished: "2026-11-20 10:02:00" }), usage: null }]])),
  });
  renderAt(`/p/1/tasks/${ID}`);
  const swarm = await screen.findByRole("region", { name: "Ход роя" });
  expect(within(swarm).getByText("По часам 9 мин · работы исполнителей 41 мин · ускорение ×4,6")).toBeTruthy();
  expect(within(swarm).getByText("Влито 1 из 3 · осталось 2")).toBeTruthy();
  const lane = await within(swarm).findByRole("region", { name: "Дорожка: dev-2" });
  expect(await within(lane).findByText("2 мин")).toBeTruthy();
  expect(within(lane).getByText("Ждёт слияния")).toBeTruthy();
  expect(within(swarm).getByText("Контракт")).toBeTruthy();
  expect(within(swarm).getByText("Сборка")).toBeTruthy();
  expect(within(swarm).getByText("Влита")).toBeTruthy();
});

function detail(over: Partial<TaskDetail> = {}): TaskDetail {
  return { ...task({ id: ID, status: "work", children: { total: 3, done: 1 } }), body: "Текст", events: [], ...over };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    [`GET ${API}`]: detail(),
    [`GET /api/projects/1/tasks?parent=${ID}`]: SUBS,
    "GET /api/projects/1/tasks": [task({ id: ID }), ...SUBS],
    ...over,
  });
}

test("nextSubtaskId: первый свободный суффикс, проходит TaskIdSchema", () => {
  expect(nextSubtaskId(ID, [])).toBe(`${ID}_2`);
  expect(nextSubtaskId(ID, [`${ID}_2`, `${ID}_3`])).toBe(`${ID}_4`);
  expect(nextSubtaskId(ID, [`${ID}_3`])).toBe(`${ID}_2`);
});

test("прогресс «влито 1 из 3», счётчики и список подзадач со ссылками", async () => {
  api();
  renderAt(`/p/1/tasks/${ID}`);
  expect(await screen.findByRole("heading", { name: "Подзадачи · 3" })).toBeTruthy();
  const list = await screen.findByRole("list", { name: "Список подзадач" });
  expect(screen.getByText("влито 1 из 3")).toBeTruthy();
  const bar = screen.getByRole("progressbar", { name: "Прогресс подзадач" });
  expect(bar.getAttribute("aria-valuenow")).toBe("1");
  expect(bar.getAttribute("aria-valuemax")).toBe("3");
  const counts = screen.getByRole("list", { name: "Подзадачи по статусам" });
  expect(counts.textContent).toContain("идут параллельно 1");
  expect(counts.textContent).toContain("готовы 1");
  expect(within(list).getByRole("link", { name: "Вторая" }).getAttribute("href")).toBe(`/p/1/tasks/${ID}_3`);
});

test("доска подзадач: те же колонки, только подзадачи этой задачи", async () => {
  api();
  const user = userEvent.setup();
  renderAt(`/p/1/tasks/${ID}`);
  await screen.findByRole("list", { name: "Список подзадач" });
  await user.click(screen.getByRole("radio", { name: "Доска" }));
  const work = await screen.findByRole("region", { name: "В работе" });
  expect(within(work).getByText("Вторая")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Новые" })).getByText("Третья")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Готово" })).getByText("Первая")).toBeTruthy();
});

test("пустой список: «Подзадач нет» и добавление", async () => {
  api({ [`GET /api/projects/1/tasks?parent=${ID}`]: [], [`GET ${API}`]: detail({ children: undefined }) });
  renderAt(`/p/1/tasks/${ID}`);
  expect(await screen.findByText("Подзадач нет")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Добавить подзадачу" })).toBeTruthy();
});

test("добавление: черновик с parent_id и первым свободным id", async () => {
  let created = false;
  const { calls } = api({
    [`GET /api/projects/1/tasks?parent=${ID}`]: () => json(created ? [...SUBS, sub(5, "draft", "Четвёртая")] : SUBS),
    "POST /api/projects/1/tasks": () => {
      created = true;
      return json(sub(5, "draft", "Четвёртая"));
    },
  });
  const user = userEvent.setup();
  renderAt(`/p/1/tasks/${ID}`);
  await screen.findByRole("list", { name: "Список подзадач" });
  await user.type(screen.getByRole("textbox", { name: "Заголовок подзадачи" }), "Четвёртая");
  await user.click(screen.getByRole("button", { name: "Добавить подзадачу" }));
  await waitFor(() => expect(screen.getByRole("link", { name: "Четвёртая" })).toBeTruthy());
  const post = calls.find((c) => c.method === "POST")!;
  expect(post.body).toMatchObject({ id: `${ID}_5`, title: "Четвёртая", draft: true, parent_id: ID });
  expect(window.location.pathname).not.toContain("_5");
});

test("подзадача: ссылка на родителя, блока «Подзадачи» нет", async () => {
  const child = `${ID}_2`;
  api({
    [`GET /api/projects/1/tasks/${child}`]: { ...task({ id: child, status: "new", parent_id: ID }), body: "", events: [] },
    "GET /api/projects/1/tasks": [task({ id: ID, title: "Большая задача" })],
  });
  renderAt(`/p/1/tasks/${child}`);
  const link = await screen.findByRole("link", { name: ID });
  expect(link.getAttribute("href")).toBe(`/p/1/tasks/${ID}`);
  await waitFor(() => expect(link.parentElement?.textContent).toBe(`Часть задачи ${ID}: Большая задача`));
  expect(screen.queryByText(/^Подзадачи ·/)).toBeNull();
});

test("отказ закрыть родителя: ссылки на открытые подзадачи", async () => {
  api({
    [`POST ${API}/done`]: () =>
      json(
        { error: "conflict", message: `${ID} нельзя закрыть: есть незакрытые подзадачи — ${ID}_3 (work), ${ID}_4 (new)` },
        409,
      ),
  });
  const user = userEvent.setup();
  renderAt(`/p/1/tasks/${ID}`);
  await user.click(await screen.findByRole("button", { name: "Закрыть" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Закрыть" }));
  const alert = await screen.findByText("Задачу нельзя закрыть, пока не готовы подзадачи:");
  const box = alert.closest("div")!;
  expect(within(box).getByRole("link", { name: `${ID}_3` }).getAttribute("href")).toBe(`/p/1/tasks/${ID}_3`);
  expect(within(box).getByRole("link", { name: `${ID}_4` })).toBeTruthy();
});
