import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, projectOverview, readiness } from "../../test/fixtures.ts";

vi.mock("sonner", async (orig) => ({ ...(await orig<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const A = project({ id: 1, name: "alpha", check: "npm test", review: true });
const B = project({ id: 2, name: "beta", path: "/work/beta", main_branch: "dev", auto_merge: true });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({ "GET /api/health": HEALTH, "GET /api/projects": [A, B], ...over });
}

const OA = projectOverview({ ...A, counts: { draft: 0, new: 3, work: 1, review: 0, hold: 0, done: 5, old: 0 } });
const OB = projectOverview({ ...B, path_exists: false, current_branch: "feature/x" });
const OVERVIEW = { "GET /api/projects/overview": [OA, OB] };

test("список: карточки с путём, ветками, счётчиками, ссылками", async () => {
  api(OVERVIEW);
  renderAt("/projects");
  const alpha = await screen.findAllByRole("link", { name: "alpha" });
  expect(alpha[0]!.getAttribute("href")).toBe("/p/1");
  expect(screen.getAllByRole("link", { name: "beta" })[0]!.getAttribute("href")).toBe("/p/2");
  expect(screen.getByText("/work/beta")).toBeTruthy();
  expect(screen.getByText("feature/x")).toBeTruthy();
  expect(screen.getByText(/сейчас:/)).toBeTruthy();
  const counts = within(screen.getAllByText("Новые")[0]!.closest("ul")!).getAllByRole("listitem").map((e) => e.textContent);
  expect(counts).toEqual(["Новые3", "В работе1", "На проверке0", "На паузе0", "Готово5"]);
  expect(screen.getByTitle("/work/beta")).toBeTruthy();
  expect(screen.getAllByText("работают исполнители: 0")).toHaveLength(2);
  const main = within(screen.getByRole("main"));
  expect(main.getAllByRole("link", { name: "Доска" }).map((e) => e.getAttribute("href"))).toEqual(["/p/1", "/p/2"]);
  expect(main.getAllByRole("link", { name: "Настройки" }).map((e) => e.getAttribute("href"))).toEqual([
    "/projects/1/edit",
    "/projects/2/edit",
  ]);
  expect(screen.getByRole("link", { name: "Подключить проект" }).getAttribute("href")).toBe("/projects/new");
});

test("карточка: описание, стек до пяти и «+N», цель, ссылки, кнопки", async () => {
  const rich = projectOverview({
    ...A,
    description: "Трекер задач для агентов",
    stack: ["TypeScript", "React", "Node", "SQLite", "Vite", "Zod", "Vitest"],
    goal: "Выпустить 1.0",
    links: [{ label: "Репозиторий", url: "https://example.com/r" }],
  });
  api({ "GET /api/projects/overview": [rich] });
  renderAt("/projects");
  await screen.findByText("Трекер задач для агентов");
  const stack = screen.getByRole("list", { name: "Стек" });
  expect(within(stack).getAllByRole("listitem").map((e) => e.textContent)).toEqual([
    "TypeScript",
    "React",
    "Node",
    "SQLite",
    "Vite",
    "+2",
  ]);
  expect(screen.getByText("Выпустить 1.0")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Репозиторий" }).getAttribute("href")).toBe("https://example.com/r");
  const links = (n: string) => within(screen.getByRole("main")).getByRole("link", { name: n }).getAttribute("href");
  expect(links("Доска")).toBe("/p/1");
  expect(links("День")).toBe("/p/1/day");
  expect(links("База знаний")).toBe("/p/1/kb");
  expect(links("Настройки")).toBe("/projects/1/edit");
  expect(screen.getByText("готово 6 из 6")).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("Проекты — SHEBERHANA"));
});

test("карточка без описания: «готово 4 из 6» и ссылка «Добавить описание» на раздел формы", async () => {
  api({ "GET /api/projects/overview": [projectOverview({ ...A, readiness: readiness(["description", "rules"]) })] });
  renderAt("/projects");
  expect(await screen.findByText("готово 4 из 6")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Добавить описание" }).getAttribute("href")).toBe("/projects/1/edit?section=about");
  expect(screen.getByRole("link", { name: "Добавить описание" }).className).toContain("min-h-7");
  expect(screen.getByRole("button", { name: /^Действия с проектом/ })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Написать правила" }).getAttribute("href")).toBe("/projects/1/edit?section=rules");
});

test("папка не найдена — отметка только у нужного проекта", async () => {
  api(OVERVIEW);
  renderAt("/projects");
  expect(await screen.findByText("папка не найдена")).toBeTruthy();
  expect(screen.getAllByText(/поправьте путь в настройках/)).toHaveLength(1);
});

test("пустой список — подсказка", async () => {
  api({ "GET /api/projects/overview": [] });
  renderAt("/projects");
  expect(await screen.findByText(/проектов нет, подключите первый/i)).toBeTruthy();
  expect(screen.getAllByRole("link", { name: "Подключить проект" })).toHaveLength(2);
});

async function openConfirm(user: ReturnType<typeof userEvent.setup>) {
  await screen.findAllByRole("link", { name: "alpha" });
  await user.click(screen.getByRole("button", { name: "Действия с проектом alpha" }));
  await user.click(await screen.findByRole("menuitem", { name: "Отключить" }));
  return await screen.findByRole("alertdialog");
}

test("отключение: диалог → PATCH archived:true", async () => {
  const { calls } = api({ ...OVERVIEW, "PATCH /api/projects/1": { ...A, archived: true } });
  const user = userEvent.setup();
  renderAt("/projects");
  const dialog = await openConfirm(user);
  expect(within(dialog).getByText(/Отключить проект «alpha»\?/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Отключить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/projects/1", body: { archived: true } });
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Проект отключён", undefined));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("отмена диалога — запроса нет", async () => {
  const { calls } = api(OVERVIEW);
  const user = userEvent.setup();
  renderAt("/projects");
  const dialog = await openConfirm(user);
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(calls.some((c) => c.method === "PATCH")).toBe(false);
});

test("409 при отключении — текст сервиса виден", async () => {
  api({
    ...OVERVIEW,
    "PATCH /api/projects/1": () =>
      json({ error: "conflict", message: "Сначала остановите исполнителей проекта (2)" }, 409),
  });
  const user = userEvent.setup();
  renderAt("/projects");
  const dialog = await openConfirm(user);
  await user.click(within(dialog).getByRole("button", { name: "Отключить" }));
  expect(await screen.findByText(/Сначала остановите исполнителей проекта \(2\)/)).toBeTruthy();
});

test("есть исполнители — «Отключить» неактивна", async () => {
  api({ "GET /api/projects/overview": [projectOverview({ ...A, runners: 2 }), OB] });
  renderAt("/projects");
  const user = userEvent.setup();
  await screen.findAllByRole("link", { name: "alpha" });
  await user.click(screen.getByRole("button", { name: "Действия с проектом alpha" }));
  const item = await screen.findByRole("menuitem", { name: "Отключить" });
  expect(item.getAttribute("aria-disabled")).toBe("true");
  expect(item.getAttribute("title")).toMatch(/сначала остановите исполнителей/);
  expect(screen.getByText("работают исполнители: 2")).toBeTruthy();
});

test("показать отключённые: запрос archived=1, «Вернуть» → PATCH archived:false", async () => {
  const off = projectOverview({ ...B, archived: true });
  const { calls } = api({
    "GET /api/projects/overview": [OA],
    "GET /api/projects/overview?archived=1": [OA, off],
    "PATCH /api/projects/2": { ...B, archived: false },
  });
  const user = userEvent.setup();
  renderAt("/projects");
  await screen.findAllByRole("link", { name: "alpha" });
  await user.click(screen.getByRole("switch", { name: "Показать отключённые" }));
  expect(await screen.findByText("отключён")).toBeTruthy();
  expect(calls.some((c) => c.url === "/api/projects/overview?archived=1")).toBe(true);
  await user.click(screen.getByRole("button", { name: "Действия с проектом beta" }));
  await user.click(await screen.findByRole("menuitem", { name: "Вернуть" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/projects/2", body: { archived: false } });
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Проект возвращён", undefined));
});
