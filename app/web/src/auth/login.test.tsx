import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomMemberView, RoomOverview } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../test/helpers.tsx";
import { agent, project } from "../test/fixtures.ts";
import { LINK_FAILED, resetRedeemedLinks } from "../pages/login/LoginPage.tsx";
import type { MyWaiting } from "../api/me.ts";
import { personPath } from "./viewer.ts";

// Вход людей и интерфейс по роли (SPR-46-WEB-LOGIN).

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const T0 = "2026-12-01 10:00:00";
const ALPHA = project({ id: 1, name: "alpha" });
const BETA = project({ id: 2, name: "beta" });

function userMe(role: "member" | "viewer", projects = [{ id: 1, name: "alpha", role }]) {
  return {
    actor: { kind: "user", user_id: 2, name: "Аня" },
    user: { id: 2, name: "Аня", telegram_user_id: 77, telegram_username: "anya", disabled: false, created: T0, is_owner: false },
    projects,
  };
}

const OWNER_ME = { actor: { kind: "owner", user_id: 1, name: "owner" }, user: null, projects: [] };

const WAITING: MyWaiting = {
  user: { id: 2, name: "Аня", owner: false },
  items: [
    {
      kind: "retest",
      project_id: 1,
      project_name: "alpha",
      topic_num: 12,
      task_id: null,
      title: "Не работает вход",
      text: "BUG-12 «Не работает вход»: ждёт вашей перепроверки",
      since: T0,
      deadline: "2026-12-02 10:00:00",
      overdue: false,
      stage: 0,
      who: ["Аня"],
      mine: true,
      link: "/p/1/room/12",
    },
    {
      kind: "task",
      project_id: 1,
      project_name: "alpha",
      topic_num: null,
      task_id: "SPR-1-WEB-A",
      title: "Проверить вход",
      text: "Проверить вход: ваша задача",
      since: T0,
      deadline: null,
      overdue: true,
      stage: 1,
      who: ["Аня"],
      mine: true,
      link: "/p/1/tasks/SPR-1-WEB-A",
    },
  ],
  reminders: [],
  unread: 0,
};

const html = (status: number) => () => new Response("<!doctype html><p>sheberhana</p>", { status, headers: { "Content-Type": "text/html" } });

function personApi(role: "member" | "viewer", extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/projects": [ALPHA],
    "GET /api/me": userMe(role),
    "GET /api/me/waiting": WAITING,
    "GET /api/dashboard": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    ...extra,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetRedeemedLinks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("вход по ссылке: код принят — «кто я» заново и личное «Ждёт меня»", async () => {
  let signed = false;
  const { calls } = personApi("member", {
    "GET /login/K7Q2M": () => {
      signed = true;
      return html(200)();
    },
    "GET /api/me": () => (signed ? json(userMe("member")) : json({ error: "unauthorized", message: "войдите" }, 401)),
  });
  const { router } = renderAt("/login/K7Q2M");
  // страница ссылки — без меню
  expect(screen.queryByRole("navigation", { name: "Разделы" })).toBeNull();
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  expect(await screen.findByRole("link", { name: "BUG-12 «Не работает вход»: ждёт вашей перепроверки" })).toBeTruthy();
  // код тратится один раз
  expect(sent(calls, "GET", "/login/K7Q2M")).toHaveLength(1);
});

test("вход по ссылке: устаревший код — понятный текст, что написать боту", async () => {
  mockApi({ "GET /login/OLD": html(403), "GET /api/me": () => json({ error: "unauthorized", message: "войдите" }, 401) });
  const { router } = renderAt("/login/OLD");
  expect(await screen.findByText(LINK_FAILED)).toBeTruthy();
  expect(LINK_FAILED).toContain("/login");
  expect(router.state.location.pathname).toBe("/login/OLD");
  expect(screen.getByRole("heading", { level: 1, name: "Вход" })).toBeTruthy();
});

test("без сессии и без токена — экран «Войдите», а не страницы с ошибками", async () => {
  mockApi({
    "GET /api/me": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/health": HEALTH,
    "GET /api/projects": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/dashboard": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/dashboard/attention": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/dashboard/home": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/quota": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/notifications/unread": () => json({ error: "unauthorized", message: "войдите" }, 401),
    "GET /api/notifications": () => json({ error: "unauthorized", message: "войдите" }, 401),
  });
  renderAt("/p/1/agents");
  expect(await screen.findByText("Войдите: напишите боту /login")).toBeTruthy();
  // подсказка владельцу — первой, команда отдельным моноширинным элементом
  const cmd = screen.getByText("sheberhana open");
  expect(cmd.tagName).toBe("CODE");
  expect(screen.getByText(/Вы за компьютером, где работает sheberhana\?/)).toBeTruthy();
  const hint = screen.getByText(/Вы за компьютером/);
  const bot = screen.getByText("Войдите: напишите боту /login");
  expect(hint.compareDocumentPosition(bot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText(/Напишите боту sheberhana в Telegram/)).toBeTruthy();
  expect(screen.queryByRole("navigation", { name: "Разделы" })).toBeNull();
  expect(screen.queryByText(/Не удалось/)).toBeNull();
});

test("шапка: кто вошёл — имя и роль в текущем проекте; «Выйти» гасит вход", async () => {
  localStorage.setItem("sheberhana.project", "1");
  let out = false;
  const { calls } = personApi("member", {
    "GET /api/me": () => (out ? json({ error: "unauthorized", message: "войдите" }, 401) : json(userMe("member"))),
    "POST /api/logout": () => {
      out = true;
      return json({ revoked: true });
    },
  });
  const user = userEvent.setup();
  renderAt("/");
  const who = await screen.findByRole("button", { name: "Вы вошли: Аня, участник" });
  expect(who.textContent).toContain("Аня");
  expect(who.textContent).toContain("участник");
  await user.click(who);
  await user.click(await screen.findByRole("menuitem", { name: "Выйти" }));
  expect(await screen.findByText("Войдите: напишите боту /login")).toBeTruthy();
  expect(sent(calls, "POST", "/api/logout")).toHaveLength(1);
});

test("участник не видит «Исполнители», «Влить», «Настройки»; переключатель — только его проекты", async () => {
  localStorage.setItem("sheberhana.project", "1");
  const { calls } = personApi("member", {
    "GET /api/me": userMe("member", [
      { id: 1, name: "alpha", role: "member" },
      { id: 2, name: "beta", role: "viewer" },
    ]),
    "GET /api/projects": [ALPHA, BETA],
  });
  const user = userEvent.setup();
  renderAt("/");
  // личное «Ждёт меня» вместо панели владельца; переход в тему и задачу
  expect(await screen.findByRole("link", { name: /ждёт вашей перепроверки/ })).toHaveProperty("pathname", "/p/1/room/12");
  expect(screen.getByRole("link", { name: "Проверить вход: ваша задача" })).toHaveProperty("pathname", "/p/1/tasks/SPR-1-WEB-A");
  expect(screen.queryByRole("button", { name: "Влить" })).toBeNull();
  expect(sent(calls, "GET", "/api/dashboard/attention")).toHaveLength(0);

  // меню: только его разделы; низа панели (расход, настройки) нет
  const nav = screen.getByRole("navigation", { name: "Разделы" });
  expect([...nav.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Ждёт меня", "Доска", "Документы", "База знаний"]);
  expect(screen.queryByRole("navigation", { name: "Расход и настройки" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Настройки" })).toBeNull();

  // переключатель проектов — его проекты с ролью, без «Подключить проект» и «Все проекты»
  await user.click(screen.getByRole("button", { name: "Проект" }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["alphaучастник", "betaнаблюдатель"]);
  expect(within(menu).queryByText("Подключить проект")).toBeNull();
  await user.keyboard("{Escape}");

  // палитра: ни «Исполнителей», ни «Настроек», ни действий владельца
  await user.keyboard("{Control>}k{/Control}");
  const dialog = await screen.findByRole("dialog");
  const options = within(dialog).getAllByRole("option").map((o) => o.textContent);
  for (const gone of ["Сегодня", "Идеи", "Чат", "Граф", "Проект"]) expect(options).not.toContain(gone);
  expect(options).toContain("Документы");
  for (const owner of ["Исполнители", "Настройки", "Расход", "Подключить проект", "Новая задача", "Журнал"]) expect(options).not.toContain(owner);
});

test("участник по прямой ссылке на раздел владельца — «только для владельца» вместо страницы с ошибками", async () => {
  personApi("member", {
    "GET /api/projects/1": ALPHA,
    "GET /api/agents": () => json({ error: "forbidden", message: "только владельцу" }, 403),
    "GET /api/runners": () => json({ error: "forbidden", message: "только владельцу" }, 403),
  });
  renderAt("/p/1/agents");
  expect(await screen.findByRole("heading", { level: 1, name: "Раздел только для владельца" })).toBeTruthy();
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
});

const HUMAN: RoomMemberView = { id: 3, room_id: 1, kind: "human", agent_id: null, name: "Аня", role: "tester", on_duty: false, agent_name: null };
const ROOM: RoomOverview = {
  room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 },
  members: [HUMAN],
  counts: [],
};

function chatApi(role: "member" | "viewer") {
  return personApi(role, {
    "GET /api/projects/1": ALPHA,
    "GET /api/agents": [agent({ id: 5, name: "ann", model: "sonnet" })],
    "GET /api/projects/1/room": ROOM,
    "GET /api/projects/1/room/topics": [],
    "GET /api/projects/1/room/messages": { messages: [], next_before: null },
  });
}

test("старый адрес комнаты «Чат» ведёт человека на доску проекта (комната ушла из меню)", async () => {
  for (const role of ["member", "viewer"] as const) {
    chatApi(role);
    const { router, unmount } = renderAt("/p/1/chat");
    await waitFor(() => expect(router.state.location.pathname).toBe("/p/1"));
    expect(screen.queryByRole("combobox", { name: "Сообщение" })).toBeNull();
    unmount();
  }
});

test("владелец по токену — всё как раньше: меню с «Настройками», без «Выйти»", async () => {
  mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [ALPHA],
    "GET /api/me": OWNER_ME,
    "GET /api/dashboard": () => json({ error: "boom", message: "нет" }, 500),
    "GET /api/quota": () => json({ error: "boom", message: "нет" }, 500),
    "GET /api/notifications/unread": () => json({ error: "boom", message: "нет" }, 500),
    "GET /api/notifications": () => json({ error: "boom", message: "нет" }, 500),
  });
  renderAt("/usage");
  const footer = await screen.findByRole("navigation", { name: "Расход и настройки" });
  expect(within(footer).getByRole("link", { name: "Настройки" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: /^Вы вошли/ })).toBeNull());
});

test("разделы человека: его страницы открыты, страницы владельца — нет", () => {
  for (const p of ["/", "/p/1", "/p/1/tasks/SPR-1-WEB-A", "/p/1/chat", "/p/1/room/3", "/p/1/docs", "/p/1/docs/4", "/p/1/kb", "/p/1/kb/4", "/p/1/kb/decisions", "/p/1/kb/decisions/2", "/login/abc"]) {
    expect([p, personPath(p)]).toEqual([p, true]);
  }
  for (const p of ["/today", "/board", "/ideas", "/usage", "/settings", "/roles", "/people", "/p/1/agents", "/p/1/overview", "/p/1/tasks/new", "/p/1/tasks/quick", "/p/1/tasks/X/edit", "/p/1/docs/new", "/p/1/kb/new", "/p/1/kb/4/edit", "/p/1/kb/graph", "/projects"]) {
    expect([p, personPath(p)]).toEqual([p, false]);
  }
});
