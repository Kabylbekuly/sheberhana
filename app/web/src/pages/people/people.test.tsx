import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuditEntry, ProjectMember, RoomTelegramStatus, User } from "@sheberhana/shared";
import { json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";
import type { Me, UserSession } from "../../api.ts";
import { lastSeen, telegramText } from "./labels.ts";
import { pickOption } from "../../test/select.ts";

// SPR-46-WEB-PEOPLE: «Люди» — список, добавление с кодом /join, роли по проектам, отключение, «Выйти везде».

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const T0 = "2026-12-01 10:00:00";
const HASH = "0".repeat(64);

const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

const user = (over: Partial<User> & { id: number; name: string }): User => ({
  telegram_user_id: null,
  telegram_username: null,
  created: T0,
  disabled: false,
  is_owner: false,
  ...over,
});

const OWNER = user({ id: 1, name: "Владелец", is_owner: true });
const ANYA = user({ id: 2, name: "Аня", telegram_user_id: 501, telegram_username: "anya" });
const BORIS = user({ id: 3, name: "Борис", disabled: true });

const member = (user_id: number, name: string, role: ProjectMember["role"]): ProjectMember => ({
  user_id,
  name,
  role,
  disabled: false,
  added: T0,
  added_by: 1,
});

const session = (id: number, last_seen: string): UserSession => ({ id, user_id: 2, created: T0, last_seen, user_agent: "Safari на iPhone" });

const me = (kind: Me["actor"]["kind"]): Me => ({
  actor: kind === "owner" ? { kind, user_id: 1, name: "Владелец" } : { kind, user_id: 2, name: "Аня" },
  user: null,
  projects: [],
});

const tgStatus: RoomTelegramStatus = {
  configured: true,
  bot: "sheberhana_bot",
  linked: true,
  title: "Команда beta",
  is_forum: false,
  linked_at: T0,
  bot_admin: true,
  pending_code: false,
  error: null,
  members: [],
};

const entry = (id: number, action: string, target: string): AuditEntry => ({
  id,
  at: T0,
  actor: "user:2",
  action,
  target,
  project_id: 1,
  details: {},
  prev_hash: HASH,
  hash: HASH,
  actor_name: "Аня",
});

/** Время через `ms` от сейчас в формате сервиса (местное). */
function later(ms: number): string {
  const d = new Date(Date.now() + ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/me": me("owner"),
    "GET /api/projects": PROJECTS,
    "GET /api/users": [OWNER, ANYA, BORIS],
    "GET /api/projects/1/members": [member(2, "Аня", "member")],
    "GET /api/projects/2/members": [member(2, "Аня", "viewer"), member(3, "Борис", "member")],
    "GET /api/users/2/sessions": { items: [session(7, later(-3 * 3600_000)), session(6, later(-2 * 86400_000))] },
    "GET /api/users/3/sessions": { items: [] },
    "GET /api/audit": { items: [entry(11, "task.done-human", "SPR-1-WEB-ADD_BUTTON"), entry(10, "user.login", "user:2")], next_before: null },
    ...extra,
  });
}

/** Полоса вкладок «Настроек»: подписи. */
const tabs = () =>
  within(screen.getByRole("navigation", { name: "Вкладки настроек" }))
    .getAllByRole("link")
    .map((a) => a.textContent);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("подписи: Telegram и последний вход по сессиям", () => {
  expect(telegramText(ANYA)).toBe("@anya");
  expect(telegramText(user({ id: 5, name: "x", telegram_user_id: 9 }))).toBe("привязан");
  expect(telegramText(BORIS)).toBe("не привязан");
  expect(lastSeen([])).toBeNull();
  expect(lastSeen([session(1, "2026-12-01 09:00:00"), session(2, "2026-12-01 11:00:00")])).toBe("2026-12-01 11:00:00");
});

test("список: имя, Telegram, проекты и роли, последний вход, отключён; вкладка «Люди» у владельца", async () => {
  api();
  renderAt("/people");
  const table = await screen.findByRole("table", { name: "Люди" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(4));
  const row = (id: number) => table.querySelector(`[data-user-id="${id}"]`)!;
  await waitFor(() => expect(row(2).textContent).toContain("3 ч назад"));
  expect(row(2).textContent).toContain("@anya");
  expect(row(2).textContent).toContain("alpha — участник");
  expect(row(2).textContent).toContain("beta — наблюдатель");
  expect(within(row(2) as HTMLElement).getByRole("link", { name: "Аня" }).getAttribute("href")).toBe("/people/2");
  expect(row(3).textContent).toContain("не привязан");
  expect(row(3).textContent).toContain("beta — участник");
  expect(row(3).textContent).toContain("отключён");
  await waitFor(() => expect(row(3).textContent).toContain("не входит"));
  expect(row(1).textContent).toContain("все проекты");
  expect(row(1).textContent).toContain("по токену");
  expect(tabs()).toContain("Люди");
  expect(tabs().indexOf("Люди")).toBe(tabs().indexOf("Внешние ИИ") - 1);
});

test("пункт «Люди» только владельцу: человеку со своим входом — ни вкладки, ни списка", async () => {
  const { calls } = api({ "GET /api/me": me("user") });
  renderAt("/people");
  expect(await screen.findByRole("heading", { level: 1, name: "Раздел только для владельца" })).toBeTruthy();
  // «Настройки» человеку не открываются вовсе (SPR-46-WEB-LOGIN): ни вкладок, ни списка людей
  expect(screen.queryByRole("navigation", { name: "Вкладки настроек" })).toBeNull();
  expect(sent(calls, "GET", "/api/users")).toHaveLength(0);
});

test("пока неизвестно, кто открыл сайт, вкладки «Люди» нет; владельцу с телефона — есть", async () => {
  api({ "GET /api/me": () => json({ error: "internal", message: "нет" }, 500) });
  const { unmount } = renderAt("/models");
  await screen.findByRole("navigation", { name: "Вкладки настроек" });
  expect(tabs()).not.toContain("Люди");
  unmount();
  api({ "GET /api/me": me("phone") });
  renderAt("/models");
  // «Люди» — в свёрнутой группе «Дополнительно» (SPR-73): раскрыть её
  const nav = await screen.findByRole("navigation", { name: "Вкладки настроек" });
  await userEvent.setup().click(within(nav).getByRole("button", { name: "Дополнительно" }));
  await waitFor(() => expect(tabs()).toContain("Люди"));
});

test("«Добавить человека»: имя, проект, роль в проекте и в чате → код /join с объяснением; роль в проекте ставится", async () => {
  const added = user({ id: 4, name: "Вера" });
  let invited = false;
  const { calls } = api({
    "GET /api/users": () => json(invited ? [OWNER, ANYA, BORIS, added] : [OWNER, ANYA, BORIS]),
    "GET /api/projects/1/room/telegram": tgStatus,
    "GET /api/projects/2/room/telegram": tgStatus,
    "POST /api/projects/2/room/members/invite": () => {
      invited = true;
      return json({ code: "K7Q2M", command: "/join K7Q2M", name: "Вера", role: "analyst", expires: later(86400_000), bot: "sheberhana_bot" }, 201);
    },
    "PUT /api/projects/2/members": (req: Request) =>
      req.json().then((b: { members: { user_id: number; role: string }[] }) => json(b.members.map((m) => member(m.user_id, "x", m.role as ProjectMember["role"])))),
  });
  const ue = userEvent.setup();
  renderAt("/people");
  await ue.click(await screen.findByRole("button", { name: "Добавить человека" }));
  const form = await screen.findByRole("form", { name: "Добавить человека" });
  // пустое имя — ошибка у поля, запроса нет
  await ue.click(within(form).getByRole("button", { name: "Получить код" }));
  expect(sent(calls, "POST", "/api/projects/2/room/members/invite")).toHaveLength(0);
  expect(sent(calls, "POST", "/api/projects/1/room/members/invite")).toHaveLength(0);

  await ue.type(within(form).getByRole("textbox", { name: /Имя/ }), "Вера");
  await pickOption(ue, within(form).getByRole("combobox", { name: "Проект" }), "2");
  await pickOption(ue, within(form).getByRole("combobox", { name: "Роль в проекте" }), "viewer");
  await pickOption(ue, within(form).getByRole("combobox", { name: "Роль в чате" }), "analyst");
  await ue.click(within(form).getByRole("button", { name: "Получить код" }));

  expect(await screen.findByLabelText("Команда для Вера")).toBeTruthy();
  expect(screen.getByLabelText("Команда для Вера").textContent).toBe("/join K7Q2M");
  const code = document.querySelector('[data-part="invite-code"]')!;
  expect(code.textContent).toContain("@sheberhana_bot");
  expect(code.textContent).toContain("«beta»");
  expect(code.textContent).toContain("аналитик");
  expect(code.textContent).toContain("наблюдатель");
  expect(code.textContent).toContain("/login");
  expect(sent(calls, "POST", "/api/projects/2/room/members/invite")[0]!.body).toEqual({ name: "Вера", role: "analyst" });
  // сервис сделал Веру участником (member) — роль в проекте сменена на выбранную, остальные как были
  await waitFor(() => expect(sent(calls, "PUT", "/api/projects/2/members")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/projects/2/members")[0]!.body).toEqual({
    members: [
      { user_id: 2, role: "viewer" },
      { user_id: 3, role: "member" },
      { user_id: 4, role: "viewer" },
    ],
  });
});

test("«Добавить человека»: бот Telegram не настроен — ссылка на настройку, кнопка недоступна", async () => {
  api({ "GET /api/projects/1/room/telegram": { ...tgStatus, configured: false, bot: null, linked: false } });
  const ue = userEvent.setup();
  renderAt("/people");
  await ue.click(await screen.findByRole("button", { name: "Добавить человека" }));
  const link = await screen.findByRole("link", { name: "Уведомления → Telegram" });
  expect(link.getAttribute("href")).toBe("/notifications#telegram");
  expect((screen.getByRole("button", { name: "Получить код" }) as HTMLButtonElement).disabled).toBe(true);
});

test("карточка: роль в проекте меняется и снимается — весь список участников проекта", async () => {
  const { calls } = api({
    "PUT /api/projects/1/members": (req: Request) =>
      req.json().then((b: { members: { user_id: number; role: string }[] }) => json(b.members.map((m) => member(m.user_id, "Аня", m.role as ProjectMember["role"])))),
    "PUT /api/projects/2/members": () => json([member(3, "Борис", "member")]),
  });
  const ue = userEvent.setup();
  renderAt("/people/2");
  expect(await screen.findByRole("heading", { level: 1, name: "Аня" })).toBeTruthy();
  const roles = await screen.findByRole("list", { name: "Роли по проектам" });
  const alpha = within(roles).getByRole("combobox", { name: "alpha" }) as HTMLSelectElement;
  const beta = within(roles).getByRole("combobox", { name: "beta" }) as HTMLSelectElement;
  await waitFor(() => expect(alpha.value).toBe("member"));
  expect(beta.value).toBe("viewer");

  await pickOption(ue, alpha, "owner");
  await waitFor(() => expect(sent(calls, "PUT", "/api/projects/1/members")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/projects/1/members")[0]!.body).toEqual({ members: [{ user_id: 2, role: "owner" }] });
  await waitFor(() => expect(alpha.value).toBe("owner"));

  await pickOption(ue, beta, "");
  await waitFor(() => expect(sent(calls, "PUT", "/api/projects/2/members")).toHaveLength(1));
  expect(sent(calls, "PUT", "/api/projects/2/members")[0]!.body).toEqual({ members: [{ user_id: 3, role: "member" }] });
  await waitFor(() => expect(beta.value).toBe(""));
});

test("карточка: «Отключить» — только после подтверждения; отключённого можно включить", async () => {
  let current = ANYA;
  const { calls } = api({
    "GET /api/users": () => json([OWNER, current, BORIS]),
    "PATCH /api/users/2": (req: Request) =>
      req.json().then((b: { disabled: boolean }) => {
        current = { ...current, disabled: b.disabled };
        return json(current);
      }),
  });
  const ue = userEvent.setup();
  renderAt("/people/2");
  await ue.click(await screen.findByRole("button", { name: "Отключить" }));
  let dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Отключить Аня?");
  await ue.click(within(dialog).getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent(calls, "PATCH", "/api/users/2")).toHaveLength(0);

  await ue.click(screen.getByRole("button", { name: "Отключить" }));
  dialog = await screen.findByRole("alertdialog");
  await ue.click(within(dialog).getByRole("button", { name: "Отключить" }));
  await waitFor(() => expect(sent(calls, "PATCH", "/api/users/2")).toHaveLength(1));
  expect(sent(calls, "PATCH", "/api/users/2")[0]!.body).toEqual({ disabled: true });
  expect(await screen.findByRole("button", { name: "Включить" })).toBeTruthy();
  expect(screen.getAllByText("отключён").length).toBeGreaterThan(0);

  await ue.click(screen.getByRole("button", { name: "Включить" }));
  await waitFor(() => expect(sent(calls, "PATCH", "/api/users/2")).toHaveLength(2));
  expect(sent(calls, "PATCH", "/api/users/2")[1]!.body).toEqual({ disabled: false });
});

test("карточка: сессии, «Выйти везде» и последние действия; у владельца — ни «Отключить», ни сессий", async () => {
  let open = true;
  const { calls } = api({
    "GET /api/users/2/sessions": () =>
      json({ items: open ? [session(7, later(-3 * 3600_000)), session(6, later(-2 * 86400_000))] : [] }),
    "DELETE /api/users/2/sessions": () => {
      open = false;
      return json({ revoked: 2 });
    },
  });
  const ue = userEvent.setup();
  const { unmount } = renderAt("/people/2");
  const list = await screen.findByRole("list", { name: "Сессии" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  expect(list.textContent).toContain("Safari на iPhone");
  const actions = await screen.findByRole("list", { name: "Последние действия" });
  expect(actions.textContent).toContain("task.done-human");
  expect(within(actions).getByRole("link", { name: "SPR-1-WEB-ADD_BUTTON" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-ADD_BUTTON");
  expect(calls.some((c) => c.url.startsWith("/api/audit?actor=user%3A2"))).toBe(true);

  await ue.click(screen.getByRole("button", { name: "Выйти везде" }));
  await waitFor(() => expect(sent(calls, "DELETE", "/api/users/2/sessions")).toHaveLength(1));
  expect(await screen.findByText(/Открытых сессий нет/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Выйти везде" }) as HTMLButtonElement).disabled).toBe(true);
  unmount();

  renderAt("/people/1");
  expect(await screen.findByText("Владелец видит все проекты и управляет ими.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Отключить" })).toBeNull();
  expect(screen.queryByRole("list", { name: "Сессии" })).toBeNull();
  await waitFor(() => expect(calls.some((c) => c.url.startsWith("/api/audit?actor=owner"))).toBe(true));
});

test("карточка: нет такого человека", async () => {
  api();
  renderAt("/people/99");
  expect(await screen.findByText("Такого человека нет")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Ко всем людям" }).getAttribute("href")).toBe("/people");
});
