import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { optionLabels } from "../../../test/select.ts";
import { agent, kbPage, kbTree, kbTreeItem, project, task } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TREE = kbTree({
  pages: [
    kbTreeItem({ id: 3, title: "Что строим" }),
    kbTreeItem({ id: 4, parent_id: 3, kind: "requirements", title: "Требования" }),
    kbTreeItem({ id: 6, parent_id: 4, kind: "free", title: "Детали" }),
    kbTreeItem({ id: 5, kind: "decisions", title: "Решения", position: 1 }),
  ],
});

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/kb": TREE,
    "GET /api/projects/1/kb/pages/4": kbPage({ id: 4, parent_id: 3, kind: "requirements", title: "Требования", body: "Список.", version: 2 }),
    ...extra,
  });
}

test("новая страница с ?parent=3 шлёт POST с parent_id и переходит на её адрес", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "POST /api/projects/1/kb/pages": kbPage({ id: 9, parent_id: 3, title: "Новая" }),
    "GET /api/projects/1/kb/pages/9": kbPage({ id: 9 }),
  });
  const { router } = renderAt("/p/1/kb/new?parent=3");
  await user.type(await screen.findByLabelText(/Заголовок/), "Новая");
  await user.type(screen.getByLabelText("Текст (Markdown)"), "Привет");
  await user.click(screen.getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb/9"));
  const post = calls.find((c) => c.method === "POST");
  expect(post?.body).toMatchObject({ title: "Новая", parent_id: 3, body: "Привет" });
});

test("правка шлёт PATCH с изменёнными полями и base_version; 409 — сообщение, текст остаётся", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "PATCH /api/projects/1/kb/pages/4": () => json({ error: "conflict", message: "конфликт" }, 409),
  });
  renderAt("/p/1/kb/4/edit");
  const body = await screen.findByLabelText("Текст (Markdown)");
  await user.clear(body);
  await user.type(body, "Мой текст");
  await user.type(screen.getByLabelText("Что изменено"), "правка");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  const alert = await screen.findByText(/Страницу уже изменили/);
  expect(alert.textContent).toContain("Скопируйте свой текст и откройте страницу заново");
  expect((screen.getByLabelText("Текст (Markdown)") as HTMLTextAreaElement).value).toBe("Мой текст");
  const patch = calls.find((c) => c.method === "PATCH");
  expect(patch?.body).toEqual({ base_version: 2, body: "Мой текст", note: "правка" });
});

test("вкладка «Просмотр» показывает [[ссылку]] ссылкой", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/p/1/kb/4/edit");
  const body = await screen.findByLabelText("Текст (Markdown)");
  await user.clear(body);
  await user.click(body);
  await user.paste("См. [[Решения]]");
  await user.click(screen.getByRole("tab", { name: "Просмотр" }));
  const link = await screen.findByRole("link", { name: "Решения" });
  expect(link.getAttribute("href")).toBe("/p/1/kb/5");
});

test("?title= в адресе новой страницы заполняет заголовок", async () => {
  api();
  renderAt("/p/1/kb/new?title=%D0%A0%D0%B5%D1%88%D0%B5%D0%BD%D0%B8%D1%8F");
  expect(((await screen.findByLabelText(/Заголовок/)) as HTMLInputElement).value).toBe("Решения");
});

test("[[ открывает подсказку: стрелки и Enter вставляют [[Заголовок]], Esc закрывает", async () => {
  const user = userEvent.setup();
  api({
    "GET /api/projects/1/kb/search?q=%D0%A0%D0%B5%D1%88": [
      { page_id: 5, title: "Решения", kind: "decisions", snippet: "" },
      { page_id: 4, title: "Требования", kind: "requirements", snippet: "" },
    ],
  });
  renderAt("/p/1/kb/4/edit");
  const body = (await screen.findByLabelText("Текст (Markdown)")) as HTMLTextAreaElement;
  await user.clear(body);
  await user.click(body);
  // в user.keyboard литеральная «[» пишется удвоенной
  await user.keyboard("См. [[[[Реш");
  const list = await screen.findByRole("listbox", { name: "Подсказка ссылок" });
  const options = within(list).getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(["Решениястраница", "Требованиястраница"]);
  expect(options[0]!.getAttribute("aria-selected")).toBe("true");
  await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
  expect(body.value).toBe("См. [[Решения]]");
  expect(screen.queryByRole("listbox")).toBeNull();

  await user.keyboard(" и [[[[Реш");
  await screen.findByRole("listbox");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(body.value).toBe("См. [[Решения]] и [[Реш");
});

test("после [[@ подсказка предлагает агентов, после [[SPR — задачи", async () => {
  const user = userEvent.setup();
  api({
    "GET /api/agents": [agent({ id: 7, name: "dev-2" }), agent({ id: 8, name: "lead" })],
    "GET /api/projects/1/tasks": [task({ id: "SPR-1-WEB-A", title: "Первая" })],
  });
  renderAt("/p/1/kb/4/edit");
  const body = (await screen.findByLabelText("Текст (Markdown)")) as HTMLTextAreaElement;
  await user.clear(body);
  await user.click(body);
  await user.keyboard("[[[[@de");
  const agents = await screen.findByRole("listbox");
  expect(within(agents).getAllByRole("option")).toHaveLength(1);
  await user.keyboard("{Enter}");
  expect(body.value).toBe("[[@dev-2]]");
  await user.keyboard(" [[[[SPR");
  const tasks = await screen.findByRole("option", { name: /SPR-1-WEB-A/ });
  await user.click(tasks);
  expect(body.value).toBe("[[@dev-2]] [[SPR-1-WEB-A]]");
});

test("в списке родителей нет самой страницы и её потомков", async () => {
  api();
  renderAt("/p/1/kb/4/edit");
  const select = await screen.findByLabelText("Родитель");
  const names = await optionLabels(userEvent.setup(), select);
  expect(names).toEqual(["— корень —", "Что строим", "Решения"]);
});

test("Ctrl+Enter сохраняет ровно одним запросом", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "PATCH /api/projects/1/kb/pages/4": kbPage({ id: 4, version: 3 }),
  });
  renderAt("/p/1/kb/4/edit");
  const title = await screen.findByLabelText(/Заголовок/);
  await user.type(title, "!");
  await user.keyboard("{Control>}{Enter}{Enter}{/Control}");
  await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").length).toBe(1));
  await new Promise((r) => setTimeout(r, 50));
  expect(calls.filter((c) => c.method === "PATCH").length).toBe(1);
});

test("уход с несохранёнными изменениями спрашивает подтверждение", async () => {
  const user = userEvent.setup();
  api();
  const { router } = renderAt("/p/1/kb/4/edit");
  await user.type(await screen.findByLabelText(/Заголовок/), "!");
  void router.navigate("/p/1/kb");
  expect(await screen.findByRole("alertdialog", { name: "Уйти без сохранения?" })).toBeTruthy();
  expect(router.state.location.pathname).toBe("/p/1/kb/4/edit");
});
