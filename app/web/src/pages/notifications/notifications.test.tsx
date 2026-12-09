import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@sheberhana/shared";
import type { Notification as QNotification, NotificationSettings, TelegramStatus } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, newClient, renderAt } from "../../test/helpers.tsx";
import { project } from "../../test/fixtures.ts";
import { connectEvents } from "../../events.ts";
import { wantsBrowser } from "./browser.ts";
import { TELEGRAM_POLL_MS } from "./telegram.tsx";
import { NotificationSettingsPage } from "./NotificationSettingsPage.tsx";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const PROJECTS = [project({ id: 1, name: "alpha" }), project({ id: 2, name: "beta", path: "/work/beta" })];

function note(over: Partial<QNotification> = {}): QNotification {
  return {
    id: 1,
    kind: "hold_question",
    project_id: 1,
    task_id: "SPR-1-WEB-A",
    title: "Вопрос по SPR-1-WEB-A",
    text: "какой цвет кнопки?",
    url: "/p/1/tasks/SPR-1-WEB-A",
    time: "2026-11-28 10:00:00",
    read: false,
    ...over,
  };
}

/** Подставной `Notification` браузера: запоминает показанные и запросы разрешения. */
class FakeNotification {
  static permission: NotificationPermission = "default";
  static shown: FakeNotification[] = [];
  static requested = 0;
  static grantOnRequest: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => {
    FakeNotification.requested++;
    FakeNotification.permission = FakeNotification.grantOnRequest;
    return FakeNotification.permission;
  });
  static reset(permission: NotificationPermission = "default") {
    FakeNotification.permission = permission;
    FakeNotification.shown = [];
    FakeNotification.requested = 0;
  }
  title: string;
  options: NotificationOptions | undefined;
  onclick: (() => void) | null = null;
  closed = false;
  constructor(title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.shown.push(this);
  }
  close() {
    this.closed = true;
  }
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

beforeEach(() => {
  localStorage.clear();
  FakeNotification.reset();
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setHidden(false);
});

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": PROJECTS,
    "GET /api/dashboard": () => json({ error: "nope", message: "нет" }, 500),
    "GET /api/quota": () => json({ error: "nope", message: "нет" }, 500),
    "GET /api/notifications/unread-count": { count: 0 },
    "GET /api/notifications/settings": DEFAULT_NOTIFICATION_SETTINGS,
    "GET /api/pair/sessions": { items: [] },
    ...over,
  });
}

// --- настройки

type User = ReturnType<typeof userEvent.setup>;

/** Страница без каркаса: меню каркаса само грузит список проектов, он бы смазал проверку ленивой загрузки. */
function renderPage() {
  return render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/notifications"]}>
        <NotificationSettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const openProjects = async (user: User) => user.click(await screen.findByRole("button", { name: "Проекты" }));
const openTelegram = async (user: User) => user.click(await screen.findByRole("button", { name: "Telegram" }));

test("настройки: таблица «вид × каналы» читается с сервера; без привязанного чата столбец Telegram недоступен", async () => {
  const saved: NotificationSettings = {
    ...DEFAULT_NOTIFICATION_SETTINGS,
    rules: { ...DEFAULT_NOTIFICATION_SETTINGS.rules, merged: { app: true, browser: true, telegram: true } },
    quiet_hours: { from: "22:30", to: "07:00" },
    projects: [2],
  };
  api({ "GET /api/notifications/settings": saved });
  const user = userEvent.setup();
  renderAt("/notifications");
  expect(await screen.findByRole("heading", { level: 1, name: "Уведомления" })).toBeTruthy();
  const table = await screen.findByRole("table", { name: "Виды событий и каналы" });
  const box = (name: string) => within(table).getByRole("checkbox", { name });
  // чат не привязан: отметки видны, но менять нельзя; подсказка ведёт к блоку «Telegram»
  expect(table.querySelector("[data-slot=telegram-hint]")?.textContent).toContain("чат не привязан");
  for (const name of ["Влито: Telegram", "Сбой: Telegram", "Вопрос агента: Telegram"]) {
    expect(box(name).hasAttribute("disabled")).toBe(true);
  }
  expect(box("Влито: браузер").hasAttribute("disabled")).toBe(false);
  // блок «Telegram» свёрнут; подсказка раскрывает его и ставит в него фокус
  expect(screen.queryByRole("region", { name: "Telegram" })).toBeNull();
  await user.click(within(table).getByRole("link", { name: "подключить" }));
  const block = await screen.findByRole("region", { name: "Telegram" });
  await waitFor(() => expect(document.activeElement).toBe(block));
  expect(block.querySelector<HTMLElement>("[data-slot=telegram-state]")?.dataset.state).toBe("off");
  expect(box("Вопрос агента: браузер").getAttribute("aria-checked")).toBe("true");
  expect(box("Влито: браузер").getAttribute("aria-checked")).toBe("true");
  expect(box("Влито: Telegram").getAttribute("aria-checked")).toBe("true");
  expect(box("Запас на исходе: браузер").getAttribute("aria-checked")).toBe("false");
  // «В приложении» — всегда и не выключается
  expect(box("Сбой: в приложении (всегда)").hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("switch", { name: "Молчать в тихие часы" }).getAttribute("aria-checked")).toBe("true");
  expect((screen.getByLabelText("С") as HTMLInputElement).value).toBe("22:30");
  expect((screen.getByLabelText("До") as HTMLInputElement).value).toBe("07:00");
  // список проектов — за раскрытием «Проекты»
  expect(screen.queryByRole("checkbox", { name: "beta" })).toBeNull();
  await openProjects(user);
  expect((await screen.findByRole("checkbox", { name: "beta" })).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("checkbox", { name: "alpha" }).getAttribute("aria-checked")).toBe("false");
});

test("настройки: правки уходят PUT и после перезагрузки те же", async () => {
  let stored: NotificationSettings = DEFAULT_NOTIFICATION_SETTINGS;
  const { calls } = api({
    "GET /api/notifications/settings": () => json(stored),
    "PUT /api/notifications/settings": async (req: Request) => {
      stored = (await req.json()) as NotificationSettings;
      return json(stored);
    },
  });
  const user = userEvent.setup();
  renderAt("/notifications");
  const table = await screen.findByRole("table", { name: "Виды событий и каналы" });
  await user.click(within(table).getByRole("checkbox", { name: "Сбой: браузер" }));
  await user.click(within(table).getByRole("checkbox", { name: "Влито: браузер" }));
  await user.click(screen.getByRole("switch", { name: "Молчать в тихие часы" }));
  const from = screen.getByLabelText("С");
  await user.clear(from);
  await user.type(from, "23:15");
  await openProjects(user);
  await user.click(await screen.findByRole("checkbox", { name: "alpha" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Сохранено")).toBeTruthy();
  const put = calls.find((c) => c.method === "PUT");
  expect(put?.url).toBe("/api/notifications/settings");
  const body = put!.body as NotificationSettings;
  expect(body.rules.failed).toEqual({ app: true, browser: false, telegram: false });
  expect(body.rules.merged).toEqual({ app: true, browser: true, telegram: false });
  expect(body.rules.hold_question).toEqual({ app: true, browser: true, telegram: false });
  expect(body.quiet_hours).toEqual({ from: "23:15", to: "08:00" });
  expect(body.projects).toEqual([1]);

  // «перезагрузка»: новое приложение читает то, что сохранено
  cleanup();
  renderAt("/notifications");
  const again = await screen.findByRole("table", { name: "Виды событий и каналы" });
  expect(within(again).getByRole("checkbox", { name: "Сбой: браузер" }).getAttribute("aria-checked")).toBe("false");
  expect(within(again).getByRole("checkbox", { name: "Влито: браузер" }).getAttribute("aria-checked")).toBe("true");
  expect((screen.getByLabelText("С") as HTMLInputElement).value).toBe("23:15");
  await openProjects(user);
  expect((await screen.findByRole("checkbox", { name: "alpha" })).getAttribute("aria-checked")).toBe("true");
});

test("настройки: неверное время тихих часов — ошибка у поля, без запроса; ошибка сервиса — видна", async () => {
  const { calls } = api({
    "PUT /api/notifications/settings": () => json({ error: "bad_request", message: "сервис отказал" }, 400),
  });
  const user = userEvent.setup();
  renderAt("/notifications");
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  await user.click(screen.getByRole("switch", { name: "Молчать в тихие часы" }));
  const to = screen.getByLabelText("До");
  await user.clear(to);
  await user.type(to, "25:00");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText("Время в виде ЧЧ:ММ")).toBeTruthy();
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
  await user.clear(to);
  await user.type(to, "07:00");
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(await screen.findByText(/сервис отказал/)).toBeTruthy();
});

test("настройки: загрузка и ошибка загрузки", async () => {
  let fail: (r: Response) => void = () => {};
  api({ "GET /api/notifications/settings": () => new Promise<Response>((resolve) => (fail = resolve)) });
  renderAt("/notifications");
  expect(await screen.findByText("загрузка…")).toBeTruthy();
  fail(json({ error: "boom", message: "упало" }, 500));
  expect(await screen.findByRole("button", { name: "Повторить" })).toBeTruthy();
});

// --- Telegram

const TG_OFF: TelegramStatus = { configured: false, bot: null, paired: false, pairing: false, last_error: null, last_error_at: null };

/** Подставной сервер Telegram: состояние живёт в `state`, настройки отдают его как есть. */
function telegramApi(initial: Partial<TelegramStatus> = {}, over: Record<string, unknown> = {}) {
  const box = { state: { ...TG_OFF, ...initial } as TelegramStatus };
  const mock = api({
    "GET /api/notifications/settings": () => json({ ...DEFAULT_NOTIFICATION_SETTINGS, telegram: box.state }),
    "PUT /api/notifications/settings": async (req: Request) => {
      const { telegram: _ignored, ...body } = (await req.json()) as NotificationSettings;
      return json({ ...body, telegram: box.state });
    },
    "PUT /api/notifications/telegram": () => {
      box.state = { ...box.state, configured: true, bot: "sheber_bot" };
      return json(box.state);
    },
    "POST /api/notifications/telegram/pair": () => {
      box.state = { ...box.state, pairing: true };
      return json({ code: "ab12cd34", bot: "sheber_bot", link: "https://t.me/sheber_bot?start=ab12cd34", expires: "2026-11-28 10:10:00" });
    },
    "POST /api/notifications/telegram/test": () => json(box.state),
    "DELETE /api/notifications/telegram": () => {
      box.state = { ...TG_OFF };
      return json(box.state);
    },
    ...over,
  });
  return { ...mock, box };
}

const tgBlock = () => screen.findByRole("region", { name: "Telegram" });
const tgState = (block: HTMLElement) => block.querySelector<HTMLElement>("[data-slot=telegram-state]")?.dataset.state;

test("настройки: при открытии нет GET /api/projects; после раскрытия «Проекты» — есть, флажки сохраняются как раньше", async () => {
  const { calls } = api({
    "PUT /api/notifications/settings": async (req: Request) => json(await req.json()),
  });
  const user = userEvent.setup();
  renderPage();
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  const projectCalls = () => calls.filter((c) => c.url.split("?")[0] === "/api/projects");
  expect(projectCalls()).toHaveLength(0);
  expect(screen.queryByRole("checkbox", { name: "alpha" })).toBeNull();
  await openProjects(user);
  await waitFor(() => expect(projectCalls().length).toBeGreaterThan(0));
  expect(await screen.findByRole("checkbox", { name: "alpha" })).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "beta" }).getAttribute("aria-checked")).toBe("false");
  await user.click(screen.getByRole("checkbox", { name: "alpha" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url === "/api/notifications/settings")).toBe(true));
  const body = calls.find((c) => c.method === "PUT" && c.url === "/api/notifications/settings")!.body as NotificationSettings;
  expect(body.projects).toEqual([1]);
  await waitFor(() => expect(screen.getByRole("region", { name: "Сводка" }).textContent).toContain("проектов: 1"));
});

test("настройки: сводка отражает ответ getNotificationSettings — Telegram привязан / не привязан", async () => {
  api({
    "GET /api/notifications/settings": {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quiet_hours: { from: "22:30", to: "07:00" },
      projects: [2],
      telegram: { ...TG_OFF, configured: true, bot: "sheber_bot", paired: true },
    },
  });
  renderPage();
  const summary = await screen.findByRole("region", { name: "Сводка" });
  expect(summary.textContent).toContain("браузер: выкл");
  expect(summary.textContent).toContain("Telegram привязан");
  expect(summary.textContent).toContain("тихие часы 22:30–07:00");
  expect(summary.textContent).toContain("проектов: 1");
  cleanup();
  api();
  renderPage();
  const off = await screen.findByRole("region", { name: "Сводка" });
  expect(off.textContent).toContain("Telegram не привязан");
  expect(off.textContent).toContain("тихие часы выключены");
  expect(off.textContent).toContain("все проекты");
});

test("Telegram: три шага — токен, код привязки, «чат привязан» по опросу и «Проверить»; столбец правил открывается", async () => {
  const { calls, box } = telegramApi();
  const user = userEvent.setup();
  renderAt("/notifications");
  await openTelegram(user);
  const block = await tgBlock();
  const table = screen.getByRole("table", { name: "Виды событий и каналы" });
  const check = () => within(block).getByRole("button", { name: "Проверить Telegram" });
  expect(tgState(block)).toBe("off");
  expect(check().hasAttribute("disabled")).toBe(true);
  expect(within(block).queryByRole("button", { name: "Получить код" })).toBeNull();

  // шаг 1: токен — поле password; пустой и кривой токен на сервер не уходят
  const field = within(block).getByLabelText("Токен бота") as HTMLInputElement;
  expect(field.type).toBe("password");
  await user.click(within(block).getByRole("button", { name: "Сохранить токен" }));
  expect(await within(block).findByText("Вставьте токен бота")).toBeTruthy();
  await user.type(field, "не токен");
  await user.click(within(block).getByRole("button", { name: "Сохранить токен" }));
  expect(await within(block).findByText(/Ожидается токен вида/)).toBeTruthy();
  expect(calls.some((c) => c.method === "PUT")).toBe(false);
  await user.clear(field);
  await user.type(field, " 123456:AA-b_c ");
  await user.click(within(block).getByRole("button", { name: "Сохранить токен" }));
  expect(await within(block).findByText("@sheber_bot")).toBeTruthy();
  expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ token: "123456:AA-b_c" });
  // токена на странице больше нет: поле убрано, в тексте его нет
  expect(within(block).queryByLabelText("Токен бота")).toBeNull();
  expect(document.body.textContent).not.toContain("123456:AA-b_c");
  expect(tgState(block)).toBe("configured");

  // шаг 2: код и подсказка «/start <код>»
  await user.click(within(block).getByRole("button", { name: "Получить код" }));
  expect(await within(block).findByText("/start ab12cd34")).toBeTruthy();
  expect(within(block).getByRole("link", { name: "Открыть бота в Telegram" }).getAttribute("href")).toBe(
    "https://t.me/sheber_bot?start=ab12cd34",
  );
  expect(tgState(block)).toBe("pairing");
  expect(check().hasAttribute("disabled")).toBe(true);
  expect(within(table).getByRole("checkbox", { name: "Сбой: Telegram" }).hasAttribute("disabled")).toBe(true);

  // владелец написал боту — страница узнаёт об этом сама, по опросу настроек
  box.state = { ...box.state, paired: true, pairing: false };
  await waitFor(() => expect(tgState(block)).toBe("paired"), { timeout: 2 * TELEGRAM_POLL_MS + 1000 });
  expect(within(block).getByText("чат привязан")).toBeTruthy();
  expect(within(block).queryByText("/start ab12cd34")).toBeNull();
  // столбец правил открылся, подсказки больше нет
  expect(within(table).getByRole("checkbox", { name: "Сбой: Telegram" }).hasAttribute("disabled")).toBe(false);
  expect(table.querySelector("[data-slot=telegram-hint]")).toBeNull();
  // опрос после привязки остановлен
  const polls = () => calls.filter((c) => c.method === "GET" && c.url === "/api/notifications/settings").length;
  const before = polls();
  await new Promise((r) => setTimeout(r, TELEGRAM_POLL_MS + 300));
  expect(polls()).toBe(before);

  // шаг 3: пробное сообщение
  await user.click(check());
  expect(await screen.findByText(/Пробное сообщение отправлено/)).toBeTruthy();
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/notifications/telegram/test")).toBe(true);

  // отметка в открывшемся столбце уходит вместе с настройками
  await user.click(within(table).getByRole("checkbox", { name: "Сбой: Telegram" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url === "/api/notifications/settings")).toBe(true));
  const saved = calls.find((c) => c.method === "PUT" && c.url === "/api/notifications/settings")!.body as NotificationSettings;
  expect(saved.rules.failed.telegram).toBe(true);
  // после сохранения правил блок по-прежнему «чат привязан»
  await waitFor(() => expect(screen.getAllByText("Сохранено").length).toBeGreaterThan(0));
  expect(tgState(block)).toBe("paired");
}, 15000);

test("Telegram: последняя ошибка показана текстом; сбой «Проверить» виден; «Отключить» — с подтверждением", async () => {
  const { calls, box } = telegramApi(
    { configured: true, bot: "sheber_bot", paired: true, last_error: "sendMessage: Forbidden: bot was blocked by the user", last_error_at: "2026-11-28 09:00:00" },
    { "POST /api/notifications/telegram/test": () => json({ error: "conflict", message: "Не удалось отправить — бот заблокирован" }, 409) },
  );
  const user = userEvent.setup();
  renderAt("/notifications");
  await openTelegram(user);
  const block = await tgBlock();
  expect(tgState(block)).toBe("paired");
  expect(block.querySelector("[data-slot=telegram-last-error]")?.textContent).toContain("bot was blocked by the user");

  await user.click(within(block).getByRole("button", { name: "Проверить Telegram" }));
  expect(await within(block).findByText(/бот заблокирован/)).toBeTruthy();

  // «Отмена» ничего не удаляет
  await user.click(within(block).getByRole("button", { name: "Отключить" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Отключить Telegram?");
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);

  await user.click(within(block).getByRole("button", { name: "Отключить" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Отключить" }));
  await waitFor(() => expect(tgState(block)).toBe("off"));
  expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/notifications/telegram")).toBe(true);
  expect(box.state.configured).toBe(false);
  expect(within(block).getByLabelText("Токен бота")).toBeTruthy();
  expect(block.querySelector("[data-slot=telegram-last-error]")).toBeNull();
  const table = screen.getByRole("table", { name: "Виды событий и каналы" });
  expect(within(table).getByRole("checkbox", { name: "Сбой: Telegram" }).hasAttribute("disabled")).toBe(true);
});

test("Telegram: сервис не принял токен — ошибка у формы; код выдан раньше — страница ждёт и предлагает новый", async () => {
  telegramApi({}, { "PUT /api/notifications/telegram": () => json({ error: "bad_request", message: "Telegram не принял токен — Unauthorized" }, 400) });
  const user = userEvent.setup();
  renderAt("/notifications");
  await openTelegram(user);
  let block = await tgBlock();
  await user.type(within(block).getByLabelText("Токен бота"), "1:abc");
  await user.click(within(block).getByRole("button", { name: "Сохранить токен" }));
  expect(await within(block).findByText(/Telegram не принял токен/)).toBeTruthy();
  expect(tgState(block)).toBe("off");

  cleanup();
  telegramApi({ configured: true, bot: "sheber_bot", pairing: true });
  renderAt("/notifications");
  // идёт привязка — раскрытие «Telegram» открыто само
  block = await tgBlock();
  expect(screen.getByRole("button", { name: "Telegram" }).getAttribute("aria-expanded")).toBe("true");
  expect(tgState(block)).toBe("pairing");
  expect(within(block).getByText(/Код уже выдан/)).toBeTruthy();
  expect(within(block).getByRole("button", { name: "Получить новый код" })).toBeTruthy();
});

// --- разрешение браузера

test("разрешение браузера запрашивается только по кнопке; «Проверить» показывает тестовое уведомление", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/notifications");
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  const state = () => document.querySelector<HTMLElement>("[data-slot=browser-permission]");
  expect(state()?.dataset.permission).toBe("default");
  expect(state()?.textContent).toContain("ещё не разрешены");
  expect(FakeNotification.requested).toBe(0);
  expect(screen.getByRole("button", { name: "Проверить" }).hasAttribute("disabled")).toBe(true);

  await user.click(screen.getByRole("button", { name: "Разрешить уведомления браузера" }));
  await waitFor(() => expect(state()?.dataset.permission).toBe("granted"));
  expect(FakeNotification.requested).toBe(1);
  await waitFor(() => expect(screen.getByRole("region", { name: "Сводка" }).textContent).toContain("браузер: вкл"));
  expect(state()?.textContent).toContain("разрешены");
  expect(screen.queryByRole("button", { name: "Разрешить уведомления браузера" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Проверить" }));
  expect(FakeNotification.shown.map((n) => n.title)).toEqual(["SHEBERHANA: проверка уведомлений"]);
});

test("разрешение запрещено — кнопки запроса нет, подсказка про настройки браузера; без поддержки — так и сказано", async () => {
  FakeNotification.reset("denied");
  api();
  renderAt("/notifications");
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  expect(screen.getByText(/запрещены в браузере/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Разрешить уведомления браузера" })).toBeNull();
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("Notification", undefined);
  api();
  renderAt("/notifications");
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  expect(screen.getByText("браузер их не поддерживает")).toBeTruthy();
});

// --- уведомление браузера при скрытой вкладке

test("скрытая вкладка + канал browser: событие сокета показывает уведомление браузера, клик ведёт по url", async () => {
  FakeNotification.reset("granted");
  const { calls } = api({ "POST /api/notifications/5/read": note({ id: 5, read: true }) });
  FakeSocket.reset();
  const client = newClient();
  const { router } = renderAt("/notifications", { client });
  await screen.findByRole("table", { name: "Виды событий и каналы" });
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();

  // вкладка открыта — уведомления браузера нет
  act(() => FakeSocket.last().emit({ type: "notification", project_id: 1, notification: note({ id: 4, channels: ["app", "browser"] }) }));
  expect(FakeNotification.shown).toHaveLength(0);

  setHidden(true);
  // канал browser не выбран сервисом — молчим
  act(() => FakeSocket.last().emit({ type: "notification", project_id: 1, notification: note({ id: 6, channels: ["app"] }) }));
  expect(FakeNotification.shown).toHaveLength(0);

  act(() => FakeSocket.last().emit({ type: "notification", project_id: 1, notification: note({ id: 5, channels: ["app", "browser"] }) }));
  expect(FakeNotification.shown.map((n) => n.title)).toEqual(["Вопрос по SPR-1-WEB-A"]);
  expect(FakeNotification.shown[0]!.options?.body).toBe("Вопрос агента · какой цвет кнопки?");
  act(() => FakeNotification.shown[0]!.onclick?.());
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A"));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/api/notifications/5/read")).toBe(true));
  close();
});

test("wantsBrowser: без channels — по правилу вида; видимая вкладка — никогда", () => {
  const s = DEFAULT_NOTIFICATION_SETTINGS;
  expect(wantsBrowser(note({ kind: "failed" }), s, true)).toBe(true);
  expect(wantsBrowser(note({ kind: "merged" }), s, true)).toBe(false);
  expect(wantsBrowser(note({ kind: "failed" }), s, false)).toBe(false);
  expect(wantsBrowser(note({ kind: "merged", channels: ["app", "browser"] }), s, true)).toBe(true);
  expect(wantsBrowser(note({ kind: "failed", channels: ["app"] }), s, true)).toBe(false);
  expect(wantsBrowser(note(), undefined, true)).toBe(false);
});

// --- лента

test("лента: все уведомления, «Показать ещё» по before, клик — прочитано и переход", async () => {
  const page1 = { items: [note({ id: 3, title: "третье" }), note({ id: 2, title: "второе", read: true })], next_before: 2 };
  const page2 = { items: [note({ id: 1, title: "первое", project_id: 2 })], next_before: null };
  const { calls } = api({
    "GET /api/notifications/unread-count": { count: 2 },
    "GET /api/notifications?limit=50": page1,
    "GET /api/notifications?limit=50&before=2": page2,
    "POST /api/notifications/3/read": note({ id: 3, read: true }),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/notifications/all");
  expect(await screen.findByRole("heading", { level: 1, name: "Все уведомления" })).toBeTruthy();
  const list = await screen.findByRole("list", { name: "Уведомления" });
  const titles = () => [...list.querySelectorAll("[data-slot=notification]")].map((r) => r.querySelector(".break-words")?.textContent);
  expect(titles()).toEqual(["Не прочитано: третье", "второе"]);
  await user.click(screen.getByRole("button", { name: "Показать ещё" }));
  await waitFor(() => expect(titles()).toEqual(["Не прочитано: третье", "второе", "Не прочитано: первое"]));
  expect(list.textContent).toContain("beta");
  expect(screen.queryByRole("button", { name: "Показать ещё" })).toBeNull();
  expect(screen.getByRole("button", { name: "Прочитать все (2)" })).toBeTruthy();
  await user.click(within(list).getByText("третье"));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A"));
  expect(calls.some((c) => c.method === "POST" && c.url === "/api/notifications/3/read")).toBe(true);
});

test("лента: фильтр «Только непрочитанные» — запрос unread=1 и адрес ?unread=1; пусто — своё сообщение", async () => {
  const { calls } = api({
    "GET /api/notifications?limit=50": { items: [note({ id: 2, read: true })], next_before: null },
    "GET /api/notifications?unread=1&limit=50": { items: [], next_before: null },
  });
  const user = userEvent.setup();
  const { router } = renderAt("/notifications/all");
  await screen.findByRole("list", { name: "Уведомления" });
  await user.click(screen.getByRole("switch", { name: "Только непрочитанные" }));
  expect(await screen.findByText("Непрочитанных нет")).toBeTruthy();
  expect(router.state.location.search).toBe("?unread=1");
  expect(calls.some((c) => c.url === "/api/notifications?unread=1&limit=50")).toBe(true);
  expect(screen.getByRole("button", { name: "Прочитать все" }).hasAttribute("disabled")).toBe(true);
});

test("лента: пусто, загрузка и ошибка", async () => {
  api({ "GET /api/notifications": { items: [], next_before: null } });
  renderAt("/notifications/all");
  expect(await screen.findByText("Уведомлений пока нет")).toBeTruthy();
  cleanup();
  let fail: (r: Response) => void = () => {};
  api({ "GET /api/notifications": () => new Promise<Response>((resolve) => (fail = resolve)) });
  renderAt("/notifications/all");
  expect(await screen.findByText("загрузка…")).toBeTruthy();
  fail(json({ error: "boom", message: "упало" }, 500));
  expect(await screen.findByRole("button", { name: "Повторить" })).toBeTruthy();
});
