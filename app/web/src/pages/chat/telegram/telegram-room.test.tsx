import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomInvite, RoomMessageView, RoomOverview, RoomTelegramStatus } from "@sheberhana/shared";
import { FakeSocket, mockApi, sent } from "../../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../../test/legacy-pages.tsx";
import { agent, project } from "../../../test/fixtures.ts";
import { attachmentKind } from "../message/MessageAttachments.tsx";
import { leftText, secondsLeft } from "./CommandCode.tsx";
import { pickOption } from "../../../test/select.ts";

// SPR-45-WEB-TG_ROOM_SETTINGS: связь чата с группой Telegram, приглашения людей, источник и вложения сообщений.

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const R = "/api/projects/1/room";
const T0 = "2026-12-01 10:00:00";

/** Время через `ms` от сейчас в формате сервиса (местное). */
function later(ms: number): string {
  const d = new Date(Date.now() + ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function tgStatus(over: Partial<RoomTelegramStatus> = {}): RoomTelegramStatus {
  return {
    configured: true,
    bot: "sheberhana_bot",
    linked: false,
    title: null,
    is_forum: false,
    linked_at: null,
    bot_admin: null,
    pending_code: false,
    error: null,
    members: [],
    ...over,
  };
}

const LINKED = tgStatus({ linked: true, title: "Команда alpha", is_forum: false, linked_at: T0, bot_admin: false });

function overview(): RoomOverview {
  return {
    room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 },
    members: [{ id: 1, room_id: 1, kind: "human", agent_id: null, name: "owner", role: "owner", on_duty: false, agent_name: null }],
    counts: [],
  };
}

function message(over: Partial<RoomMessageView> = {}): RoomMessageView {
  return {
    id: 100,
    room_id: 1,
    topic_id: null,
    author: "Оля",
    author_role: null,
    text: "вот скриншот",
    kind: "message",
    reply_to: null,
    source: "site",
    external_id: null,
    run_id: null,
    attachments: [],
    created: T0,
    mentions: [],
    ...over,
  };
}

function api(extra: Record<string, unknown> = {}, general: RoomMessageView[] = []) {
  return mockApi({
    "GET /api/health": HEALTH,
    // владелец: без ответа /api/me чат не показывает владельческих кнопок (SPR-50-WEB-ROOM_ACTOR)
    "GET /api/me": { actor: { kind: "owner", user_id: 1, name: "owner" }, user: null, projects: [] },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/agents": [agent({ id: 5, name: "ann", model: "sonnet" })],
    [`GET ${R}`]: overview(),
    [`GET ${R}/topics`]: [],
    [`GET ${R}/messages`]: { messages: general, next_before: null },
    ...extra,
  });
}

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openTelegram() {
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const button = await screen.findByRole("button", { name: "Связать с Telegram" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  await user.click(button);
  return { user, dialog: await screen.findByRole("dialog", { name: "Связать с Telegram" }) };
}

test("диалог связи: шаги, код /link с «Скопировать» и таймером", async () => {
  const link = { code: "ab12cd34", command: "/link ab12cd34", expires: later(10 * 60 * 1000), bot: "sheberhana_bot" };
  const { calls } = api({ [`GET ${R}/telegram`]: tgStatus(), [`POST ${R}/telegram/link`]: link });
  const { user, dialog } = await openTelegram();
  const steps = await within(dialog).findAllByText(/^\d\./);
  expect(steps.map((s) => s.textContent)).toEqual([
    "1. Добавьте @sheberhana_bot в группу администратором",
    "2. Включите «Темы» в настройках группы (рекомендуется)",
    "3. Напишите в группе команду с кодом",
  ]);
  await user.click(within(dialog).getByRole("button", { name: "Получить код" }));
  const code = await within(dialog).findByLabelText("Команда для группы");
  expect(code.textContent).toBe("/link ab12cd34");
  expect(sent(calls, "POST", `${R}/telegram/link`)).toHaveLength(1);
  expect(dialog.querySelector("[data-part=code-timer]")?.textContent).toMatch(/действует ещё (10:00|9:5\d)/);
  expect(within(dialog).getByRole("button", { name: "Получить новый код" })).toBeTruthy();

  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(within(dialog).getByRole("button", { name: "Скопировать" }));
  expect(writeText).toHaveBeenCalledWith("/link ab12cd34");
});

test("связанная группа: название, форум и бот-администратор с подсказкой; «Отвязать» с подтверждением зовёт DELETE", async () => {
  const { calls } = api({ [`GET ${R}/telegram`]: LINKED, [`DELETE ${R}/telegram`]: tgStatus() });
  const { user, dialog } = await openTelegram();
  const state = await within(dialog).findByText(/Связана с группой/);
  expect(state.textContent).toContain("«Команда alpha»");
  expect(dialog.querySelector("[data-part=telegram-forum]")?.textContent).toContain("выключены");
  expect(dialog.querySelector("[data-part=telegram-forum]")?.textContent).toContain("Рекомендуется включить «Темы»");
  expect(dialog.querySelector("[data-part=telegram-admin]")?.textContent).toContain("не администратор");
  expect(dialog.querySelector("[data-part=telegram-admin]")?.textContent).toContain("Сделайте бота администратором");

  await user.click(within(dialog).getByRole("button", { name: "Отвязать" }));
  const confirm = await screen.findByRole("alertdialog", { name: "Отвязать группу?" });
  expect(sent(calls, "DELETE", `${R}/telegram`)).toHaveLength(0);
  await user.click(within(confirm).getByRole("button", { name: "Отвязать" }));
  await waitFor(() => expect(sent(calls, "DELETE", `${R}/telegram`)).toHaveLength(1));
  // после отвязки — снова шаги связи
  expect(await within(dialog).findByRole("button", { name: "Получить код" })).toBeTruthy();
});

test("бот не настроен — вместо шагов ссылка на «Уведомления → Telegram»", async () => {
  api({ [`GET ${R}/telegram`]: tgStatus({ configured: false, bot: null }) });
  const { dialog } = await openTelegram();
  const link = await within(dialog).findByRole("link", { name: "Уведомления → Telegram" });
  expect(link.getAttribute("href")).toBe("/notifications#telegram");
  expect(within(dialog).queryByRole("button", { name: "Получить код" })).toBeNull();
});

test("Участники → «Пригласить человека»: имя и роль → код /join; люди «в Telegram: @username» и «ждёт /join»", async () => {
  const invite: RoomInvite = { code: "f00d", command: "/join f00d", name: "Оля", role: "tester", expires: later(24 * 3600 * 1000), bot: "sheberhana_bot" };
  const status = tgStatus({
    ...LINKED,
    members: [{ member_id: 7, name: "Петя", role: "dev", telegram_user_id: 42, telegram_username: "petya", display_name: "Пётр" }],
  });
  const { calls } = api({ [`GET ${R}/telegram`]: status, [`POST ${R}/members/invite`]: invite });
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const button = await screen.findByRole("button", { name: "Участники" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  await user.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Участники" });
  const people = await within(dialog).findByRole("list", { name: "Люди чата" });
  expect(people.textContent).toContain("Петя");
  expect(people.textContent).toContain("в Telegram: @petya");

  const form = within(dialog).getByRole("form", { name: "Пригласить человека" });
  await user.type(within(form).getByLabelText("Имя"), "Оля");
  await pickOption(user, within(form).getByLabelText("Роль человека"), "tester");
  await user.click(within(form).getByRole("button", { name: "Пригласить человека" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/members/invite`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/members/invite`)[0]!.body).toEqual({ name: "Оля", role: "tester" });
  const code = await within(dialog).findByLabelText("Команда для Оля");
  expect(code.textContent).toBe("/join f00d");
  expect(dialog.querySelector("[data-part=invite-code]")?.textContent).toContain("в связанной группе Telegram или боту @sheberhana_bot в личку");
  const pending = within(people).getByText("ждёт /join").closest("li")!;
  expect(pending.textContent).toContain("Оля");
});

test("приглашение: бот не настроен — ссылка на настройки вместо формы", async () => {
  api({ [`GET ${R}/telegram`]: tgStatus({ configured: false, bot: null }) });
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const button = await screen.findByRole("button", { name: "Участники" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  await user.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Участники" });
  expect((await within(dialog).findByRole("link", { name: "Уведомления → Telegram" })).getAttribute("href")).toBe("/notifications#telegram");
  expect(within(dialog).queryByRole("form", { name: "Пригласить человека" })).toBeNull();
});

test("сообщение из Telegram: значок источника и картинка-вложение (по клику — во весь размер)", async () => {
  const fromTg = message({
    id: 101,
    source: "telegram",
    external_id: "-100:5",
    attachments: [
      { name: "screen.png", url: "/files/room/1/screen.png", mime: "image/png", size: 2048 },
      { name: "лог.txt", url: "/files/room/1/log.txt", mime: "text/plain", size: 512 },
      { name: "voice.ogg", url: "/files/room/1/voice.ogg", mime: "audio/ogg" },
    ],
  });
  const fromSite = message({ id: 102, author: "owner", text: "спасибо" });
  api({}, [fromTg, fromSite]);
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const feed = await screen.findByRole("log", { name: "Сообщения" });
  const tg = feed.querySelector("[data-id='101']") as HTMLElement;
  expect(tg.querySelector("[data-part=source]")?.getAttribute("data-source")).toBe("telegram");
  expect(tg.querySelector("[data-part=source]")?.getAttribute("title")).toBe("Из группы Telegram");
  expect((feed.querySelector("[data-id='102']") as HTMLElement).querySelector("[data-part=source]")).toBeNull();

  const preview = within(tg).getByRole("img", { name: "screen.png" });
  expect(preview.getAttribute("src")).toBe("/files/room/1/screen.png");
  const file = within(tg).getByRole("link", { name: /лог\.txt/ });
  expect(file.getAttribute("href")).toBe("/files/room/1/log.txt");
  expect(file.textContent).toContain("512 Б");
  const audio = tg.querySelector("audio");
  expect(audio?.getAttribute("src")).toBe("/files/room/1/voice.ogg");
  expect(tg.querySelector("[data-part=attachment-audio]")?.textContent).toContain("Расшифровка");

  await user.click(within(tg).getByRole("button", { name: "Открыть картинку screen.png" }));
  const full = await screen.findByRole("dialog", { name: "screen.png" });
  expect(within(full).getByRole("img", { name: "screen.png" }).className).toContain("max-w-full");
});

test("на ширине телефона окна не выходят за экран: ширина по экрану, прокрутка по высоте, код переносится", async () => {
  api({ [`GET ${R}/telegram`]: tgStatus(), [`POST ${R}/telegram/link`]: { code: "x".repeat(40), command: `/link ${"x".repeat(40)}`, expires: later(60_000), bot: null } });
  const { user, dialog } = await openTelegram();
  expect(dialog.className).toContain("max-w-[calc(100%-2rem)]");
  expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
  expect(dialog.className).toContain("overflow-y-auto");
  await user.click(await within(dialog).findByRole("button", { name: "Получить код" }));
  const code = await within(dialog).findByLabelText("Команда для группы");
  expect(code.className).toContain("break-all");
  expect(code.className).toContain("min-w-0");
});

test("вид вложения и таймер кода", () => {
  expect(attachmentKind({ name: "a.bin", mime: "image/jpeg" })).toBe("image");
  expect(attachmentKind({ name: "photo.JPG" })).toBe("image");
  expect(attachmentKind({ name: "v.oga" })).toBe("audio");
  expect(attachmentKind({ name: "x.png", mime: "application/pdf" })).toBe("file");
  expect(leftText(605)).toBe("10:05");
  expect(leftText(59)).toBe("0:59");
  expect(leftText(24 * 3600 - 60)).toBe("23 ч 59 мин");
  expect(secondsLeft("2026-01-01 10:00:00", new Date(2026, 0, 1, 9, 59, 0))).toBe(60);
  expect(secondsLeft("2026-01-01 10:00:00", new Date(2026, 0, 1, 10, 1, 0))).toBe(0);
  expect(secondsLeft("мусор")).toBe(0);
});
