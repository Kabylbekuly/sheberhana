import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Idea } from "@sheberhana/shared";
import { json, mockApi, sent } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { orchestra, plan, project } from "../../test/fixtures.ts";
import { ideaArchivedDate, ideaArchivedLine, ideaBadge, ideaGroup, ideaLine, ideaStep, ideaUrl } from "./labels.ts";
import { pickOption } from "../../test/select.ts";

vi.mock("../chats/ChatPage.tsx", () => ({ ChatPage: () => <h2>стр:chat</h2> }));
vi.mock("../orchestra/detail/OrchestraPage.tsx", () => ({ OrchestraPage: () => <h2>стр:orchestra</h2> }));
vi.mock("../plans/detail/PlanPage.tsx", () => ({ PlanPage: () => <h2>стр:plan</h2> }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

function idea(over: Partial<Idea> = {}): Idea {
  return {
    key: "orchestra:12",
    project_id: 1,
    project_name: "alpha",
    title: "Вход по коду из письма",
    stage: "discuss",
    waiting: null,
    last: null,
    outcome: null,
    roles: [],
    cost_total: 0,
    tasks_total: 0,
    tasks_merged: 0,
    links: { chat: 12, orchestra: null, plan: null, main_task: null },
    updated: "2026-11-29 10:00:00",
    ...over,
  };
}

const ASK = idea({
  key: "orchestra:12",
  title: "Вход по коду из письма",
  waiting: { kind: "owner_question", text: "Код живёт 10 минут или час?" },
  roles: [
    { key: "analyst", title: "Аналитик" },
    { key: "skeptic", title: "Скептик" },
  ],
  cost_total: 1.234,
});
const FAILED = idea({
  key: "orchestra:5",
  project_id: 2,
  project_name: "beta",
  title: "Тёмная тема",
  stage: "failed",
  waiting: { kind: "failed", text: "Модератор упал" },
  links: { chat: 5, orchestra: 6, plan: null, main_task: null },
});
const TALK = idea({
  key: "orchestra:14",
  title: "Поиск по базе",
  last: { author: "skeptic", text: "А если страниц тысячи?" },
  roles: [{ key: "skeptic", title: "Скептик" }],
});
const DONE = idea({
  key: "plan:9",
  project_id: 2,
  project_name: "beta",
  title: "Экспорт в CSV",
  stage: "done",
  outcome: null,
  cost_total: 3.5,
  tasks_total: 4,
  tasks_merged: 4,
  links: { chat: null, orchestra: null, plan: 9, main_task: null },
});
const ALL = [ASK, FAILED, TALK, DONE];

function api(ideas: Idea[] | (() => Response) = ALL, extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/ideas": ideas,
    "GET /api/engines": [],
    "GET /api/models": [],
    ...extra,
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const groupOf = (name: string) => screen.getByRole("list", { name });
/** Строки группы (без пунктов полосы этапов внутри строк). */
const rowsOf = (list: HTMLElement) => [...list.children] as HTMLElement[];
const filter = (name: string) => within(screen.getByRole("group", { name: "Фильтры идей" })).getByLabelText(name) as HTMLSelectElement;

test("группы «Ждёт вас», «Идёт», «Готово»; строка — проект, тема, бейдж, вопрос, роли, цена, влито", async () => {
  const { calls } = api();
  renderAt("/ideas");
  const waiting = await screen.findByRole("list", { name: "Ждёт вас" });
  expect(screen.getByRole("heading", { level: 1, name: "Идеи" })).toBeTruthy();
  expect(sent(calls, "GET", "/api/ideas")).toHaveLength(1);

  const rows = rowsOf(waiting);
  expect(rows).toHaveLength(2);
  const ask = within(rows[0]!);
  expect(ask.getByText("alpha")).toBeTruthy();
  expect(ask.getByRole("link", { name: "Вход по коду из письма" }).getAttribute("href")).toBe("/p/1/chats/12");
  expect(ask.getByText("Ждёт вашего ответа")).toBeTruthy();
  expect(ask.getByText("Код живёт 10 минут или час?")).toBeTruthy();
  expect(ask.getByText("Аналитик, Скептик")).toBeTruthy();
  expect(ask.getByText("$1.23")).toBeTruthy();
  expect(ask.getByText(/^обновлён /)).toBeTruthy();

  const failed = within(rows[1]!);
  expect(failed.getByText("Передан в оркестр №6 · сбой")).toBeTruthy();
  expect(failed.getByRole("link", { name: "Тёмная тема" }).getAttribute("href")).toBe("/p/2/orchestras/6");

  const talk = within(rowsOf(groupOf("Идёт"))[0]!);
  expect(talk.getByText("Обсуждают…")).toBeTruthy();
  // последняя реплика — с названием роли, а не ключом
  expect(talk.getByText("Скептик:", { exact: false })).toBeTruthy();
  expect(talk.getByText("А если страниц тысячи?")).toBeTruthy();

  const done = within(rowsOf(groupOf("Готово"))[0]!);
  expect(rowsOf(groupOf("Готово"))[0]!.querySelector("[data-part=badge]")?.textContent).toBe("Готово");
  expect(done.getByText("влито 4 из 4")).toBeTruthy();
  expect(done.getByRole("link", { name: "Экспорт в CSV" }).getAttribute("href")).toBe("/p/2/plans/9");
});

test("фильтры по проекту и виду хранятся в адресе; отфильтровано до нуля — своё пустое состояние", async () => {
  const user = userEvent.setup();
  api();
  const { router } = renderAt("/ideas?project=2");
  await screen.findByRole("list", { name: "Ждёт вас" });
  expect(screen.queryByText("Вход по коду из письма")).toBeNull();
  expect(screen.getByText("Тёмная тема")).toBeTruthy();
  expect(screen.getByText("Экспорт в CSV")).toBeTruthy();
  expect(filter("Проект").value).toBe("2");

  await pickOption(user, filter("Вид"), "plan");
  expect(router.state.location.search).toBe("?project=2&kind=plan");
  expect(screen.queryByText("Тёмная тема")).toBeNull();
  expect(screen.getByText("Экспорт в CSV")).toBeTruthy();

  await pickOption(user, filter("Проект"), "1");
  expect(router.state.location.search).toBe("?project=1&kind=plan");
  expect(screen.getByText("Под эти фильтры идей нет")).toBeTruthy();

  await user.click(screen.getAllByRole("button", { name: "Сбросить фильтры" })[0]!);
  expect(router.state.location.search).toBe("");
  expect(await screen.findByText("Вход по коду из письма")).toBeTruthy();
});

test("пусто: объяснение с примером и кнопка «Новая идея»", async () => {
  api([]);
  renderAt("/ideas");
  expect(await screen.findByText("Идей пока нет")).toBeTruthy();
  expect(screen.getByText(/вход в сайт по коду из письма/)).toBeTruthy();
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Новая идея" }).length).toBe(2));
});

test("ошибка загрузки и повтор", async () => {
  api(() => json({ error: "boom", message: "сломалось" }, 500));
  renderAt("/ideas");
  expect(await screen.findByText("сломалось")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Повторить/ })).toBeTruthy();
});

test("«Новая идея»: проект по умолчанию — из фильтра; «Обсудить с ролями» создаёт чат и открывает его", async () => {
  const user = userEvent.setup();
  const { calls } = api([], { "POST /api/projects/2/orchestras": () => json(orchestra({ id: 30, project_id: 2, kind: "idea" })) });
  const { router } = renderAt("/ideas?project=2");
  await screen.findByText("Идей пока нет");
  await waitFor(() => expect((screen.getAllByRole("button", { name: "Новая идея" })[0] as HTMLButtonElement).disabled).toBe(false));
  await user.click(screen.getAllByRole("button", { name: "Новая идея" })[0]!);
  const dlg = await screen.findByRole("dialog", { name: "Новая идея" });
  expect((within(dlg).getByLabelText(/Проект/) as HTMLSelectElement).value).toBe("2");
  expect((within(dlg).getByLabelText("Обсудить с ролями", { exact: false }) as HTMLInputElement).checked).toBe(true);
  await user.type(within(dlg).getByLabelText(/Ваша идея/), "  Вход по коду  ");
  await user.click(within(dlg).getByRole("button", { name: "Начать обсуждение" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/2/chats/30"));
  expect(sent(calls, "POST", "/api/projects/2/orchestras")[0]?.body).toEqual({ kind: "idea", goal: "Вход по коду" });
});

test("«Сразу план» с потолком ходов из «Дополнительно» создаёт план; ошибка — в окне", async () => {
  const user = userEvent.setup();
  let fail = true;
  const { calls } = api([], {
    "POST /api/projects/1/plans": () =>
      fail ? json({ error: "conflict", message: "В проекте уже идёт планирование" }, 409) : json(plan({ id: 41 })),
  });
  const { router } = renderAt("/ideas");
  await screen.findByText("Идей пока нет");
  await waitFor(() => expect((screen.getAllByRole("button", { name: "Новая идея" })[0] as HTMLButtonElement).disabled).toBe(false));
  await user.click(screen.getAllByRole("button", { name: "Новая идея" })[0]!);
  const dlg = await screen.findByRole("dialog", { name: "Новая идея" });
  await user.click(within(dlg).getByLabelText("Сразу план", { exact: false }));
  await user.type(within(dlg).getByLabelText(/Ваша идея/), "Экспорт в CSV");
  await user.click(within(dlg).getByText("Дополнительно"));
  await user.type(within(dlg).getByLabelText("Потолок ходов"), "50");
  await user.click(within(dlg).getByRole("button", { name: "Запустить планирование" }));
  expect(await within(dlg).findByText("В проекте уже идёт планирование")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/ideas");

  fail = false;
  await user.click(within(dlg).getByRole("button", { name: "Запустить планирование" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/plans/41"));
  expect(sent(calls, "POST", "/api/projects/1/plans").at(-1)?.body).toEqual({ goal: "Экспорт в CSV", max_turns: 50 });
});

test("«Одна задача» отправляет быструю задачу техлиду", async () => {
  const user = userEvent.setup();
  const { calls } = api([], { "POST /api/projects/1/plans/quick-task": () => json(plan({ id: 42, kind: "task" })) });
  const { router } = renderAt("/ideas?new=task");
  const dlg = await screen.findByRole("dialog", { name: "Новая идея" });
  await waitFor(() => expect((within(dlg).getByLabelText(/Проект/) as HTMLSelectElement).value).toBe("1"));
  expect((within(dlg).getByLabelText("Одна задача", { exact: false }) as HTMLInputElement).checked).toBe(true);
  await user.type(within(dlg).getByLabelText(/Ваша идея/), "Кнопка «Забыли пароль?»");
  await user.click(within(dlg).getByRole("button", { name: "Отправить техлиду" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/plans/42"));
  expect(sent(calls, "POST", "/api/projects/1/plans/quick-task")[0]?.body).toEqual({ text: "Кнопка «Забыли пароль?»" });
});

test("пустой текст не отправляется", async () => {
  const user = userEvent.setup();
  const { calls } = api([]);
  renderAt("/ideas?new=chat");
  const dlg = await screen.findByRole("dialog", { name: "Новая идея" });
  await waitFor(() => expect((within(dlg).getByLabelText(/Проект/) as HTMLSelectElement).value).toBe("1"));
  await user.click(within(dlg).getByRole("button", { name: "Начать обсуждение" }));
  expect(within(dlg).getByText("Напишите идею")).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test.each([
  ["/p/2/chats", "/ideas?project=2"],
  ["/p/2/orchestras", "/ideas?project=2"],
  ["/p/2/plans", "/ideas?project=2"],
])("старый адрес %s ведёт на %s", async (from, to) => {
  api();
  const { router } = renderAt(from);
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe(to));
  expect(await screen.findByRole("list", { name: "Ждёт вас" })).toBeTruthy();
});

test.each([
  ["/p/1/chats/3", "стр:chat"],
  ["/p/1/orchestras/3", "стр:orchestra"],
  ["/p/1/plans/5", "стр:plan"],
])("страница %s по старому адресу открывается как раньше", async (url, heading) => {
  api();
  const { router } = renderAt(url);
  expect(await screen.findByRole("heading", { name: heading })).toBeTruthy();
  expect(router.state.location.pathname).toBe(url);
});

// --- подписи строки

test("бейдж однозначно говорит, ждёт ли идея владельца и чем кончилась", () => {
  expect(ideaBadge(idea({ waiting: { kind: "summary", text: "x" }, stage: "summary" })).text).toBe("Итог готов — решите");
  expect(ideaBadge(idea({ waiting: { kind: "plan_approval", text: "x" }, stage: "plan" })).text).toBe("План готов — одобрите");
  expect(ideaBadge(idea({ waiting: { kind: "team_approval", text: "x" } })).text).toBe("Одобрите команду");
  expect(ideaBadge(idea({ waiting: { kind: "failed", text: "x" }, stage: "failed", links: { chat: null, orchestra: null, plan: 3, main_task: null } })).text).toBe(
    "Сбой — разберитесь",
  );
  expect(ideaBadge(idea({ stage: "tasks", links: { chat: 1, orchestra: 6, plan: 3, main_task: null } })).text).toBe(
    "Передан в оркестр №6 · задачи в работе",
  );
  expect(ideaBadge(idea({ stage: "stopped" }))).toEqual({ text: "Остановлена", tone: "muted" });
  expect(ideaBadge(idea({ stage: "done" }))).toEqual({ text: "Готово", tone: "muted" });
});

test("группа, вторая строка, этап и адрес строки", () => {
  expect(ideaGroup(idea({ waiting: { kind: "summary", text: "x" } }))).toBe("waiting");
  expect(ideaGroup(idea({ stage: "stopped" }))).toBe("done");
  expect(ideaGroup(idea({ stage: "plan" }))).toBe("active");

  const both = { last: { author: "owner", text: "реплика" }, outcome: "Стоит делать." };
  expect(ideaLine(idea({ ...both, waiting: { kind: "owner_question", text: "Вопрос?" } }))).toEqual({ label: "Вопрос", text: "Вопрос?" });
  expect(ideaLine(idea(both))).toEqual({ label: "Вывод", text: "Стоит делать." });
  expect(ideaLine(idea({ last: both.last }))).toEqual({ label: "owner", text: "реплика" });
  expect(ideaLine(idea())).toBeNull();

  expect(ideaStep(idea({ stage: "failed", tasks_total: 2, links: { chat: 1, orchestra: 2, plan: 3, main_task: null } }))).toBe(3);
  expect(ideaStep(idea({ stage: "stopped", outcome: "x" }))).toBe(1);

  const chain = { chat: 1, orchestra: 2, plan: 3, main_task: null };
  expect(ideaUrl(idea({ links: chain, waiting: { kind: "plan_approval", text: "x" } }))).toBe("/p/1/plans/3");
  expect(ideaUrl(idea({ links: chain }))).toBe("/p/1/orchestras/2");
});

// --- архив

test("«В архив» на строке: подтверждение, POST и строка пропадает из «Идёт» без перезагрузки", async () => {
  const user = userEvent.setup();
  let archived = false;
  const { calls } = api(() => json(archived ? [ASK, FAILED, DONE] : ALL), {
    "POST /api/ideas/orchestra%3A14/archive": () => {
      archived = true;
      return json({ ...TALK, archived_at: "2026-12-01 12:00:00" });
    },
  });
  renderAt("/ideas");
  const row = rowsOf(await screen.findByRole("list", { name: "Идёт" }))[0]!;
  await user.click(within(row).getByRole("button", { name: "В архив: Поиск по базе" }));
  const dlg = await screen.findByRole("alertdialog");
  expect(within(dlg).getByText(/Чат, план, задачи и расход сохранятся/)).toBeTruthy();
  await user.click(within(dlg).getByRole("button", { name: "В архив" }));
  await waitFor(() => expect(screen.queryByText("Поиск по базе")).toBeNull());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("list", { name: "Идёт" })).toBeNull();
  expect(sent(calls, "POST", "/api/ideas/orchestra%3A14/archive")).toHaveLength(1);
});

test("409 при архивации: причина сервиса в окне, идея остаётся", async () => {
  const user = userEvent.setup();
  api(ALL, {
    "POST /api/ideas/orchestra%3A12/archive": () =>
      json({ error: "conflict", message: "По идее сейчас работает агент (чат №12) — сначала остановите его" }, 409),
  });
  renderAt("/ideas");
  const row = rowsOf(await screen.findByRole("list", { name: "Ждёт вас" }))[0]!;
  await user.click(within(row).getByRole("button", { name: "В архив: Вход по коду из письма" }));
  const dlg = await screen.findByRole("alertdialog");
  await user.click(within(dlg).getByRole("button", { name: "В архив" }));
  expect(await within(dlg).findByText("По идее сейчас работает агент (чат №12) — сначала остановите его")).toBeTruthy();
  await user.click(within(dlg).getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.getByText("Вход по коду из письма")).toBeTruthy();
});

test("«Список: Архив»: приглушённые строки с датой архивации; «Вернуть» возвращает идею", async () => {
  const user = userEvent.setup();
  const OLD = { ...TALK, archived_at: "2026-11-30 09:15:00" };
  let back = false;
  const { calls } = api(() => json(back ? ALL : [ASK, FAILED, DONE]), {
    "GET /api/ideas?archived=1": () => json(back ? [] : [OLD]),
    "POST /api/ideas/orchestra%3A14/unarchive": () => {
      back = true;
      return json(TALK);
    },
  });
  const { router } = renderAt("/ideas");
  await screen.findByRole("list", { name: "Ждёт вас" });
  expect(screen.queryByText("Поиск по базе")).toBeNull();

  await pickOption(user, filter("Список"), "archive");
  expect(router.state.location.search).toBe("?show=archive");
  const list = await screen.findByRole("list", { name: "В архиве" });
  const row = rowsOf(list)[0]!;
  expect(row.querySelector("[data-archived]")).not.toBeNull();
  expect(within(row).getByText("В архиве с 30.11.2026")).toBeTruthy();
  expect(within(row).queryByRole("button", { name: /^В архив/ })).toBeNull();
  expect(screen.queryByText("Вход по коду из письма")).toBeNull();

  await user.click(within(row).getByRole("button", { name: "Вернуть" }));
  expect(await screen.findByText("В архиве пусто")).toBeTruthy();
  expect(sent(calls, "POST", "/api/ideas/orchestra%3A14/unarchive")).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "К актуальным" }));
  expect(router.state.location.search).toBe("");
  expect(await screen.findByText("Поиск по базе")).toBeTruthy();
});

test("подписи архива: дата и строка «В архиве с …»", () => {
  expect(ideaArchivedDate("2026-12-01 11:43:38")).toBe("01.12.2026");
  expect(ideaArchivedDate("вчера")).toBe("вчера");
  expect(ideaArchivedLine(idea({ archived_at: "2026-12-01 11:43:38" }))).toBe("В архиве с 01.12.2026");
  expect(ideaArchivedLine(idea())).toBeNull();
  expect(ideaArchivedLine(idea({ archived_at: null }))).toBeNull();
});
