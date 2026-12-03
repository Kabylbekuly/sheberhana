import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DocEntry, WorkDoc } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../../test/helpers.tsx";
import { kbPage, project } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECT = project({ id: 1, name: "alpha" });
const T0 = "2026-12-02 10:00:00";

function listItem(over: Partial<DocEntry> = {}): DocEntry {
  return {
    id: 1,
    project_id: 1,
    parent_id: null,
    view: "doc",
    kind: "free",
    position: 0,
    title: "Входящие",
    version: 1,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "Владелец",
    links: 0,
    excerpt: "",
    tasks: { total: 0, work: 0, done: 0 },
    ...over,
  };
}

function workDoc(over: Partial<WorkDoc> = {}): WorkDoc {
  return {
    id: 5,
    project_id: 1,
    title: "План релиза",
    body: "Сделать список документов <!--sheber:SPR-54-WEB-DOCS_NAV-->\n\nПроверить права <!--sheber:link-12-->",
    version: 2,
    updated: T0,
    updated_by: "owner",
    updated_by_name: "Владелец",
    ...over,
  };
}

function personMe(role: "member" | "viewer") {
  return {
    actor: { kind: "user", user_id: 2, name: "Аня" },
    user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: T0, is_owner: false },
    projects: [{ id: 1, name: "alpha", role }],
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function baseApi(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [PROJECT],
    ...extra,
  });
}

test("список документов: «Входящие» первым, карточки с началом текста, датой и задачами из текста; клик открывает документ", async () => {
  const docs = [
    listItem({
      id: 5,
      title: "План релиза",
      updated: "2026-12-02 12:00:00",
      updated_by: "user:2",
      updated_by_name: "Аня",
      links: 2,
      excerpt: "Сделать список документов. Проверить права",
      tasks: { total: 3, work: 1, done: 2 },
    }),
    listItem({ id: 1, title: "Входящие", updated_by: "owner", updated_by_name: "", links: 0 }),
    listItem({ id: 6, title: "Идеи на зиму", links: 1, excerpt: "Каток", tasks: { total: 1, work: 0, done: 0 } }),
  ];
  const doc = workDoc({ id: 5, title: "План релиза" });
  baseApi({
    "GET /api/projects/1/docs/entries":docs,
    "GET /api/projects/1/docs/5": doc,
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/docs");

  expect(await screen.findByText(/техлид предложит из него задачу/)).toBeTruthy();
  const list = await screen.findByRole("list", { name: "Документы" });
  const items = within(list).getAllByRole("listitem");
  expect(items.map((li) => within(li).getByRole("link").textContent)).toEqual(["Входящие", "План релиза", "Идеи на зиму"]);
  expect(items[0]!.getAttribute("data-inbox")).toBe("true");
  // пустой документ: «пока пусто», задач нет — про задачи ни слова; ни автора, ни «меток»
  expect(items[0]!.querySelector("[data-part=excerpt]")!.textContent).toBe("пока пусто");
  expect(items[0]!.querySelector("[data-part=doc-tasks]")).toBeNull();
  expect(items[0]!.textContent).not.toMatch(/владелец|меток/i);
  expect(items[1]!.querySelector("[data-part=excerpt]")!.textContent).toBe("Сделать список документов. Проверить права");
  expect(items[1]!.querySelector("[data-part=doc-tasks]")!.textContent).toBe("задач из текста: 3 · в работе 1 · готово 2");
  expect(items[1]!.textContent).not.toContain("Аня");
  expect(items[2]!.querySelector("[data-part=doc-tasks]")!.textContent).toBe("задач из текста: 1");

  await user.click(within(list).getByRole("link", { name: "План релиза" }));
  expect(router.state.location.pathname).toBe("/p/1/docs/5");
  expect(await screen.findByRole("heading", { level: 1, name: "План релиза" })).toBeTruthy();
  const body = document.querySelector("[data-slot=doc-body]") as HTMLTextAreaElement;
  expect(body.value).toBe("Сделать список документов\n\nПроверить права");
  expect(body.value).not.toContain("<!--sheber:");
});

const TRASHED = kbPage({ id: 5, title: "План релиза", kind: "free", deleted: T0 });

function mixed(): DocEntry[] {
  return [
    listItem({ id: 7, title: "Архитектура", view: "page", kind: "overview", updated: "2026-12-02 15:00:00", excerpt: "Как устроено" }),
    listItem({ id: 5, title: "План релиза", updated: "2026-12-02 12:00:00" }),
    listItem({ id: 1, title: "Входящие", updated: "2026-12-01 09:00:00" }),
  ];
}

test("документы и страницы БЗ одним списком: плашки вида, «Входящие» первыми, остальные от новых; адреса для владельца", async () => {
  baseApi({ "GET /api/projects/1/docs/entries": mixed() });
  renderAt("/p/1/docs");

  const list = await screen.findByRole("list", { name: "Документы" });
  const items = within(list).getAllByRole("listitem");
  expect(items.map((li) => li.getAttribute("data-doc-id"))).toEqual(["1", "7", "5"]);
  expect(items.map((li) => li.querySelector("[data-part=view]")!.textContent)).toEqual([
    "Документ",
    "База знаний · Что строим",
    "Документ",
  ]);
  expect(within(items[1]!).getByRole("link", { name: "Архитектура" }).getAttribute("href")).toBe("/p/1/kb/7/edit");
  expect(within(items[2]!).getByRole("link", { name: "План релиза" }).getAttribute("href")).toBe("/p/1/docs/5");
  expect(screen.getByRole("link", { name: "Корзина" }).getAttribute("href")).toBe("/p/1/kb/trash");
});

test("человек со входом: страница БЗ ведёт в просмотр, кнопок «В корзину» нет", async () => {
  baseApi({
    "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/me": personMe("member"),
    "GET /api/projects/1/docs/entries": mixed(),
  });
  renderAt("/p/1/docs");

  const link = await screen.findByRole("link", { name: "Архитектура" });
  await screen.findByRole("button", { name: /^Вы вошли: Аня/ });
  expect(link.getAttribute("href")).toBe("/p/1/kb/7");
  expect(screen.queryByRole("button", { name: /В корзину/ })).toBeNull();
});

test("удаление документа из списка: подтверждение, DELETE …/docs/:id, список перечитан", async () => {
  let deleted = false;
  const { calls } = baseApi({
    "GET /api/projects/1/docs/entries": () => json(deleted ? mixed().filter((e) => e.id !== 5) : mixed()),
    "DELETE /api/projects/1/docs/5": () => {
      deleted = true;
      return json(TRASHED);
    },
  });
  const user = userEvent.setup();
  renderAt("/p/1/docs");

  await user.click(await screen.findByRole("button", { name: "В корзину: План релиза" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(sent(calls, "DELETE", "/api/projects/1/docs/5")).toHaveLength(0);
  await user.click(within(dialog).getByRole("button", { name: "В корзину" }));

  await waitFor(() => expect(sent(calls, "DELETE", "/api/projects/1/docs/5")).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("link", { name: "План релиза" })).toBeNull());
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("удаление страницы БЗ из списка: текст про вложенные страницы и DELETE …/kb/pages/:id", async () => {
  const { calls } = baseApi({
    "GET /api/projects/1/docs/entries": mixed(),
    "DELETE /api/projects/1/kb/pages/7": () => json({ ...TRASHED, id: 7, title: "Архитектура" }),
  });
  const user = userEvent.setup();
  renderAt("/p/1/docs");

  await user.click(await screen.findByRole("button", { name: "В корзину: Архитектура" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("вместе с вложенными страницами");
  await user.click(within(dialog).getByRole("button", { name: "В корзину" }));
  await waitFor(() => expect(sent(calls, "DELETE", "/api/projects/1/kb/pages/7")).toHaveLength(1));
  expect(sent(calls, "DELETE", "/api/projects/1/docs/7")).toHaveLength(0);
});

test("ошибка удаления остаётся в окне", async () => {
  baseApi({
    "GET /api/projects/1/docs/entries": mixed(),
    "DELETE /api/projects/1/docs/5": () => json({ error: "forbidden", message: "только владельцу" }, 403),
  });
  const user = userEvent.setup();
  renderAt("/p/1/docs");

  await user.click(await screen.findByRole("button", { name: "В корзину: План релиза" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "В корзину" }));
  expect((await within(await screen.findByRole("alertdialog")).findByText(/только владельцу/)).textContent).toContain("только владельцу");
});

test("новый документ из строки над списком: название и Enter — POST …/docs и переход в документ", async () => {
  const created = workDoc({ id: 9, title: "Спецификация", body: "Черновик <!--sheber:link-3-->", version: 1 });
  const { calls } = baseApi({
    "GET /api/projects/1/docs/entries":[listItem()],
    "POST /api/projects/1/docs": () => json(created, 201),
    "GET /api/projects/1/docs/9": created,
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/docs");

  await screen.findByRole("list", { name: "Документы" });
  const input = screen.getByRole("textbox", { name: "Название нового документа" });
  // пустое название не отправляется: кнопка выключена, Enter ничего не делает
  expect((screen.getByRole("button", { name: "Новый документ" }) as HTMLButtonElement).disabled).toBe(true);
  await user.type(input, "   {Enter}");
  expect(sent(calls, "POST", "/api/projects/1/docs")).toHaveLength(0);

  await user.clear(input);
  await user.type(input, "  Спецификация  {Enter}");

  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/docs/9"));
  expect(sent(calls, "POST", "/api/projects/1/docs")).toEqual([
    { method: "POST", url: "/api/projects/1/docs", body: { title: "Спецификация" } },
  ]);
  expect(await screen.findByRole("heading", { level: 1, name: "Спецификация" })).toBeTruthy();
  expect((document.querySelector("[data-slot=doc-body]") as HTMLTextAreaElement | null)?.value).toBe("Черновик");
});

test("ошибка создания документа — под строкой ввода, страница остаётся", async () => {
  baseApi({
    "GET /api/projects/1/docs/entries":[listItem()],
    "POST /api/projects/1/docs": () => json({ error: "conflict", message: "документ уже есть" }, 409),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/docs");

  await screen.findByRole("list", { name: "Документы" });
  await user.type(screen.getByRole("textbox", { name: "Название нового документа" }), "Входящие");
  await user.click(screen.getByRole("button", { name: "Новый документ" }));

  expect((await screen.findByRole("alert")).textContent).toContain("документ уже есть");
  expect(router.state.location.pathname).toBe("/p/1/docs");
});

test("наблюдателю кнопка «Новый документ» не видна, список и чтение доступны", async () => {
  baseApi({
    "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/me": personMe("viewer"),
    "GET /api/projects/1/docs/entries":[listItem()],
  });
  renderAt("/p/1/docs");

  await screen.findByRole("link", { name: "Входящие" });
  await screen.findByRole("button", { name: /^Вы вошли: Аня/ });
  expect(screen.queryByRole("button", { name: "Новый документ" })).toBeNull();
});

test("участник видит кнопку «Новый документ»", async () => {
  baseApi({
    "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/me": personMe("member"),
    "GET /api/projects/1/docs/entries":[listItem()],
  });
  renderAt("/p/1/docs");

  await screen.findByRole("link", { name: "Входящие" });
  await screen.findByRole("button", { name: /^Вы вошли: Аня/ });
  expect(screen.getByRole("button", { name: "Новый документ" })).toBeTruthy();
});

test("состояния списка: загрузка, пусто и ошибка с повтором", async () => {
  let attempt = 0;
  baseApi({
    "GET /api/projects/1/docs/entries":() => {
      attempt++;
      if (attempt === 1) return json({ error: "internal", message: "база занята" }, 500);
      return json([]);
    },
  });
  const user = userEvent.setup();
  renderAt("/p/1/docs");

  expect(await screen.findByText("Не удалось загрузить документы")).toBeTruthy();
  expect(screen.getByText("база занята")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByText("Документов пока нет")).toBeTruthy();
});

test("пустой документ и ошибка загрузки документа", async () => {
  baseApi({
    "GET /api/projects/1/docs/1": workDoc({ id: 1, title: "Входящие", body: "   <!--sheber:link-1-->  " }),
    "GET /api/projects/1/docs/404": () => json({ error: "not_found", message: "документ не найден" }, 404),
  });
  const { unmount } = renderAt("/p/1/docs/1");
  expect(await screen.findByRole("heading", { level: 1, name: "Входящие" })).toBeTruthy();
  const emptyBox = screen.getByRole("textbox", { name: "Текст документа" }) as HTMLTextAreaElement;
  expect(emptyBox.value.trim()).toBe("");
  expect(emptyBox.value).not.toContain("<!--sheber:");
  unmount();

  renderAt("/p/1/docs/404");
  expect(await screen.findByText("Не удалось загрузить документ")).toBeTruthy();
  expect(screen.getByText("документ не найден")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
});
