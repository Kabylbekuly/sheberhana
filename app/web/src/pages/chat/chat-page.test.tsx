import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomMemberView, RoomMessageView, RoomOverview, RoomTopic, TopicDetail } from "@sheberhana/shared";
import { connectEvents } from "../../events.ts";
import { setLanguageForTests } from "../../i18n/index.ts";
import { FakeSocket, json, mockApi, sent } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { agent, project } from "../../test/fixtures.ts";
import { navItems } from "../../layout/nav.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const R = "/api/projects/1/room";
const T0 = "2026-12-01 10:00:00";

function topic(over: Partial<RoomTopic> = {}): RoomTopic {
  const kind = over.kind ?? "case";
  const num = over.num ?? 12;
  return {
    id: num,
    room_id: 1,
    num,
    kind,
    title: "Не работает вход",
    status: "signal",
    author: "owner",
    owner: null,
    brief: "",
    due: null,
    conclusion: null,
    decision_num: null,
    plan_id: null,
    orchestra_id: null,
    severity: null,
    env: null,
    attempts: 0,
    reopened_from: null,
    created: T0,
    updated: T0,
    closed: null,
    code: `${kind === "case" ? "BUG" : "T"}-${num}`,
    ...over,
  };
}

let nextId = 100;
function message(over: Partial<RoomMessageView> = {}): RoomMessageView {
  return {
    id: nextId++,
    room_id: 1,
    topic_id: null,
    author: "owner",
    author_role: null,
    text: "привет",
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

const ANALYST: RoomMemberView = { id: 2, room_id: 1, kind: "agent", agent_id: 5, name: "", role: "analyst", on_duty: true, agent_name: "ann" };
const OWNER: RoomMemberView = { id: 1, room_id: 1, kind: "human", agent_id: null, name: "owner", role: "owner", on_duty: false, agent_name: null };

function overview(members: RoomMemberView[] = [OWNER, ANALYST]): RoomOverview {
  return {
    room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 },
    members,
    counts: [],
  };
}

const detail = (t: RoomTopic, over: Partial<TopicDetail> = {}): TopicDetail => ({ topic: t, proposals: [], tasks: [], links: [], ...over });

const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/agents": [agent({ id: 5, name: "ann", model: "sonnet" })],
  // дерево проектов в меню грузит чаты открытого проекта
  "GET /api/projects/1/chats": [],
};

let closeEvents: (() => void) | null = null;

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  closeEvents?.();
  closeEvents = null;
  vi.unstubAllGlobals();
  await setLanguageForTests("ru");
});

function api(extra: Record<string, unknown> = {}, topics: RoomTopic[] = [], general: RoomMessageView[] = []) {
  return mockApi({
    ...BASE,
    // владелец: без ответа /api/me чат не показывает владельческих кнопок (SPR-50-WEB-ROOM_ACTOR)
    "GET /api/me": { actor: { kind: "owner", user_id: 1, name: "owner" }, user: null, projects: [] },
    [`GET ${R}`]: overview(),
    [`GET ${R}/topics`]: topics,
    [`GET ${R}/messages`]: { messages: general, next_before: null },
    ...extra,
  });
}

test("темы слева по группам и статусам со счётчиками; «Чат» — в ⌘K, в меню его нет", async () => {
  api({}, [
    topic({ num: 1, status: "signal", title: "Падает поиск" }),
    topic({ num: 2, status: "triage", title: "Кнопка не жмётся" }),
    topic({ num: 3, status: "closed", title: "Старый баг" }),
    topic({ num: 4, kind: "discussion", status: "open", title: "Онбординг" }),
    topic({ num: 5, kind: "question", status: "open", title: "Какую базу брать" }),
  ]);
  renderAt("/p/1/chat");
  const nav = await screen.findByRole("navigation", { name: "Темы чата" });
  const cases = within(nav).getByRole("region", { name: "Обращения" });
  expect(within(cases).getAllByRole("link").map((a) => a.textContent)).toEqual(["BUG-1Падает поиск", "BUG-2Кнопка не жмётся", "BUG-3Старый баг"]);
  expect([...cases.querySelectorAll("[data-part=status-group]")].map((g) => g.getAttribute("data-status"))).toEqual(["signal", "triage", "closed"]);
  // счётчик группы — открытые темы
  expect(cases.querySelector("[data-part=group-count]")?.textContent).toBe("2");
  expect(within(nav).getByRole("region", { name: "Обсуждения" }).textContent).toContain("Онбординг");
  expect(within(nav).getByRole("region", { name: "Вопросы" }).textContent).toContain("Какую базу брать");
  expect(within(nav).getByRole("link", { name: "Общий чат" }).getAttribute("aria-current")).toBe("page");
  expect(within(nav).getByRole("link", { name: /BUG-1/ }).getAttribute("href")).toBe("/p/1/room/1");

  // «Чат» ушёл из меню и палитры (SPR-65): ни там, ни там пункта нет
  const menu = screen.getByRole("navigation", { name: "Разделы" });
  expect(within(menu).queryByRole("link", { name: "Чат" })).toBeNull();
  const user = userEvent.setup();
  await user.keyboard("{Control>}k{/Control}");
  await screen.findByRole("dialog");
  expect(screen.queryByRole("option", { name: "Чат" })).toBeNull();
  expect(navItems(1).find((i) => i.label === "Чат")).toBeUndefined();
});

test("фильтр «мои» перезапрашивает темы с mine=1", async () => {
  const { calls } = api({ [`GET ${R}/topics?mine=1`]: [] }, [topic()]);
  renderAt("/p/1/chat");
  await screen.findByRole("link", { name: /BUG-12/ });
  await userEvent.setup().click(screen.getByRole("switch", { name: "Мои" }));
  await waitFor(() => expect(calls.some((c) => c.url === `${R}/topics?mine=1`)).toBe(true));
});

test("открытие темы: тред, автор-агент «роль · модель», системное приглушено, итог выделен, карточка", async () => {
  const t = topic({ status: "fixing", owner: "agent:5", attempts: 1 });
  api(
    {
      [`GET ${R}/topics/12`]: detail(t, {
        tasks: [{ id: "SPR-50-WEB-BUG1_LOGIN", title: "Починить вход", status: "work" }],
        links: [{ kind: "duplicate", direction: "in", topic: { id: 9, num: 9, code: "BUG-9", kind: "case", title: "Тоже вход", status: "closed" } }],
      }),
      [`GET ${R}/messages?topic=12`]: {
        messages: [
          message({ topic_id: 12, text: "Не работает вход" }),
          message({ topic_id: 12, author: "agent:5", author_role: "analyst", text: "Принял, разберу" }),
          message({ topic_id: 12, author: "system", kind: "system", text: "статус: triage → fixing" }),
          message({ topic_id: 12, author: "agent:5", author_role: "analyst", kind: "summary", text: "Итог: ломается кука" }),
        ],
        next_before: null,
      },
    },
    [t],
  );
  renderAt("/p/1/room/12");
  const thread = await screen.findByRole("region", { name: "Тред BUG-12" });
  await screen.findByRole("heading", { level: 1, name: "BUG-12" });
  const items = within(thread).getAllByRole("listitem");
  expect(items.map((li) => li.dataset.kind)).toEqual(["message", "message", "system", "summary"]);
  expect(items[1]!.querySelector("[data-part=author]")?.textContent).toBe("ann");
  expect(items[1]!.querySelector("[data-part=author-sub]")?.textContent).toBe("аналитик · sonnet");
  expect(within(items[1]!).getByLabelText("агент")).toBeTruthy();
  expect(items[2]!.className).toContain("text-muted-foreground");
  expect(items[3]!.className).toContain("bg-success/10");
  expect(within(items[3]!).getByText("Итог")).toBeTruthy();

  const card = screen.getByRole("complementary", { name: "Карточка BUG-12" });
  expect(card.querySelector("[data-part=status]")?.textContent).toBe("исправляется");
  expect(within(card).getByText("agent:5")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "SPR-50-WEB-BUG1_LOGIN" }).getAttribute("href")).toBe("/p/1/tasks/SPR-50-WEB-BUG1_LOGIN");
  expect(within(card).getByText("В работе")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "BUG-9 Тоже вход" }).getAttribute("href")).toBe("/p/1/room/9");
  // пункта «Чат» в меню владельца нет
  const menu = screen.getByRole("navigation", { name: "Разделы" });
  expect(within(menu).queryByRole("link", { name: "Чат" })).toBeNull();
});

test("отправка сообщения в тему: подсказка @роль, POST с номером темы, сообщение в ленте", async () => {
  const t = topic({ status: "triage" });
  const { calls } = api(
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [], next_before: null },
      [`POST ${R}/messages`]: async (req: Request) => {
        const body = (await req.json()) as { text: string };
        return json(message({ topic_id: 12, text: body.text }), 201);
      },
    },
    [t],
  );
  const user = userEvent.setup();
  renderAt("/p/1/room/12");
  const box = await screen.findByRole("combobox", { name: "Сообщение" });
  await user.type(box, "@ана");
  const option = await screen.findByRole("option", { name: "@аналитик" });
  await user.click(option);
  await user.type(box, "глянь логи");
  await user.click(screen.getByRole("button", { name: "Отправить" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/messages`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/messages`)[0]!.body).toEqual({ text: "@аналитик глянь логи", topic: 12 });
  expect(await screen.findByText("@аналитик глянь логи")).toBeTruthy();
  expect((box as HTMLTextAreaElement).value).toBe("");
});

test("кнопки обращения вызывают маршрут case с нужным действием", async () => {
  const user = userEvent.setup();
  const run = async (status: RoomTopic["status"], click: () => Promise<void>, want: unknown) => {
    const t = topic({ status });
    const { calls } = api(
      {
        [`GET ${R}/topics/12`]: detail(t),
        [`GET ${R}/messages?topic=12`]: { messages: [], next_before: null },
        [`POST ${R}/topics/12/case`]: () => json({ topic: t, task: null, reopened: null }),
      },
      [t],
    );
    renderAt("/p/1/room/12");
    await screen.findByRole("complementary", { name: "Карточка BUG-12" });
    await click();
    await waitFor(() => expect(sent(calls, "POST", `${R}/topics/12/case`)).toHaveLength(1));
    expect(sent(calls, "POST", `${R}/topics/12/case`)[0]!.body).toEqual(want);
    cleanup();
    vi.unstubAllGlobals();
  };
  const card = () => screen.getByRole("group", { name: "Действия BUG-12" });
  const press = (name: string) => user.click(within(card()).getByRole("button", { name }));
  const fill = async (label: string, text: string, confirm: string) => {
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(label, { exact: false }), text);
    await user.click(within(dialog).getByRole("button", { name: confirm }));
  };

  await run("signal", () => press("Взять в разбор"), { action: "take" });
  await run(
    "triage",
    async () => {
      await press("Дубликат…");
      await fill("Номер темы-оригинала", "BUG-3", "Закрыть как дубликат");
    },
    { action: "duplicate", of: 3 },
  );
  await run(
    "triage",
    async () => {
      await press("Не баг…");
      await fill("Почему", "так задумано", "Закрыть: не баг");
    },
    { action: "not_a_bug", reason: "так задумано" },
  );
  await run(
    "triage",
    async () => {
      await press("Нужны уточнения…");
      await fill("Что уточнить", "какой браузер?", "Спросить");
    },
    { action: "need_info", question: "какой браузер?" },
  );
  await run(
    "triage",
    async () => {
      await press("Создать задачу…");
      await fill("Описание", "поправить куку", "Создать задачу");
    },
    { action: "task", title: "Не работает вход", body: "поправить куку" },
  );
  await run("retest", () => press("✓ Работает"), { action: "retest_ok" });
  await run(
    "retest",
    async () => {
      await press("✗ Не работает…");
      await fill("Что не так", "всё так же", "Вернуть в работу");
    },
    { action: "retest_fail", what: "всё так же" },
  );
  await run("closed", () => press("Открыть заново"), { action: "reopen" });
});

test("предложение агента «дубликат»: «Согласен» шлёт duplicate, «Нет» — ответ в тему; кнопки и в системном сообщении", async () => {
  const t = topic({ status: "triage" });
  const proposal = message({
    topic_id: 12,
    author: "agent:5",
    author_role: "analyst",
    kind: "action",
    text: "предложение разбора: duplicate BUG-3\nПредлагаю закрыть как дубликат BUG-3 «Вход»: то же самое\nСамо не применится — нужно подтверждение владельца.",
  });
  const sys = message({ topic_id: 12, author: "system", kind: "system", text: "статус: signal → triage" });
  const { calls } = api(
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [sys, proposal], next_before: null },
      [`POST ${R}/topics/12/case`]: () => json({ topic: { ...t, status: "closed" }, task: null, reopened: null }),
      [`POST ${R}/messages`]: () => json(message({ topic_id: 12, text: "Нет, не согласен с предложением." }), 201),
    },
    [t],
  );
  const user = userEvent.setup();
  renderAt("/p/1/room/12");
  const thread = await screen.findByRole("region", { name: "Тред BUG-12" });
  // служебная первая строка не показывается
  expect(within(thread).queryByText(/предложение разбора:/)).toBeNull();
  // под последним системным — кнопки хода (вторая группа действий рядом с карточкой)
  const sysItem = thread.querySelector(`[data-id="${sys.id}"]`) as HTMLElement;
  expect(within(sysItem).getByRole("button", { name: "Создать задачу…" })).toBeTruthy();

  await user.click(within(thread).getByRole("button", { name: "Нет" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/messages`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/messages`)[0]!.body).toEqual({ text: "Нет, не согласен с предложением.", topic: 12, reply_to: proposal.id });

  await user.click(within(thread).getByRole("button", { name: "Согласен" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/12/case`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/topics/12/case`)[0]!.body).toEqual({ action: "duplicate", of: 3 });
});

test("живое сообщение и «пишет…» без перезагрузки; чужой проект не трогает ленту", async () => {
  const { calls } = api({}, [], [message({ text: "первое" })]);
  const r = renderAt("/p/1/chat");
  await screen.findByText("первое");
  closeEvents = connectEvents(r.client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  const gets = () => calls.filter((c) => c.method === "GET" && c.url === `${R}/messages`).length;
  const before = gets();

  act(() => FakeSocket.last().emit({ type: "room.typing", project_id: 1, room_id: 1, topic_num: null, writing: ["agent:5"] }));
  expect(await screen.findByText("Пишет: ann…")).toBeTruthy();
  act(() =>
    FakeSocket.last().emit({
      type: "room.message",
      project_id: 1,
      room_id: 1,
      topic_num: null,
      message: message({ author: "agent:5", author_role: "analyst", text: "живой ответ" }),
    }),
  );
  expect(await screen.findByText("живой ответ")).toBeTruthy();
  act(() =>
    FakeSocket.last().emit({ type: "room.message", project_id: 2, room_id: 9, topic_num: null, message: message({ text: "чужое" }) }),
  );
  act(() =>
    FakeSocket.last().emit({ type: "room.message", project_id: 1, room_id: 1, topic_num: 4, message: message({ topic_id: 4, text: "в теме" }) }),
  );
  expect(screen.queryByText("чужое")).toBeNull();
  expect(screen.queryByText("в теме")).toBeNull();
  expect(gets()).toBe(before);
});

test("«Сделать темой» у сообщения общего чата и «Новая тема»: POST темы и переход в неё", async () => {
  const src = message({ text: "У меня не грузится отчёт" });
  const created = topic({ num: 7, title: "У меня не грузится отчёт" });
  const { calls } = api(
    {
      [`POST ${R}/topics`]: () => json(detail(created), 201),
      [`GET ${R}/topics/7`]: detail(created),
      [`GET ${R}/messages?topic=7`]: { messages: [], next_before: null },
    },
    [topic({ num: 1 })],
    [src],
  );
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/chat");
  await screen.findByText("У меня не грузится отчёт");
  await user.click(screen.getByRole("button", { name: "Сделать темой" }));
  const dialog = await screen.findByRole("dialog", { name: "Сделать темой" });
  expect(within(dialog).getByLabelText("Вид")).toBeTruthy();
  expect((within(dialog).getByLabelText("Заголовок", { exact: false }) as HTMLInputElement).value).toBe("У меня не грузится отчёт");
  await user.type(within(dialog).getByLabelText("Что хотим получить"), "чтобы грузился");
  await user.click(within(dialog).getByRole("button", { name: "Открыть тему" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/room/7"));
  expect(sent(calls, "POST", `${R}/topics`)[0]!.body).toEqual({
    kind: "case",
    title: "У меня не грузится отчёт",
    brief: "чтобы грузился",
    from_message: src.id,
  });
});

test("пустые состояния: нет тем — «Новая тема»; нет агентов — «Добавить участников» и окно участников", async () => {
  const { calls } = api({
    [`GET ${R}`]: overview([OWNER]),
    [`PUT ${R}/members`]: () => json(overview([OWNER, ANALYST])),
  });
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const empty = await screen.findByText(/Тем пока нет/);
  expect(within(empty.parentElement!).getByRole("button", { name: "Новая тема" })).toBeTruthy();
  expect(screen.getByText("В общем чате пока тихо — напишите первым.")).toBeTruthy();

  await user.click(await screen.findByRole("button", { name: "Добавить участников" }));
  const dialog = await screen.findByRole("dialog", { name: "Участники" });
  expect(within(dialog).getByText(/Агентов в чате нет/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Добавить" }));
  expect(within(dialog).getByText("ann")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(sent(calls, "PUT", `${R}/members`)).toHaveLength(1));
  expect(sent(calls, "PUT", `${R}/members`)[0]!.body).toEqual({ members: [{ agent_id: 5, role: "analyst", on_duty: true }] });
});

test("на ширине телефона — одна колонка: темы → тред → карточка", async () => {
  const t = topic();
  api({ [`GET ${R}/topics/12`]: detail(t), [`GET ${R}/messages?topic=12`]: { messages: [], next_before: null } }, [t]);
  renderAt("/p/1/room/12");
  await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  const cols = document.querySelector("[data-part=columns]") as HTMLElement;
  expect(cols.className).toContain("grid-cols-1");
  expect(cols.className).toContain("lg:grid-cols-");
  expect([...cols.children].map((c) => c.getAttribute("data-part"))).toEqual(["topics-column", "thread-column", "topic-card"]);
});

test("нет такой темы — пустое состояние со ссылкой в общий чат", async () => {
  api({
    [`GET ${R}/topics/99`]: () => json({ error: "not_found", message: "нет" }, 404),
    [`GET ${R}/messages?topic=99`]: () => json({ error: "not_found", message: "нет" }, 404),
  });
  renderAt("/p/1/room/99");
  expect(await screen.findByText("Темы №99 нет")).toBeTruthy();
  expect(screen.getByRole("link", { name: "В общий чат" }).getAttribute("href")).toBe("/p/1/chat");
});

test("в английском окне «Новая тема» подпись поля «Вид» переводится как Type, а не View", async () => {
  await setLanguageForTests("en");
  api();
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  await user.click(await screen.findByRole("button", { name: "New topic" }));
  const dialog = await screen.findByRole("dialog", { name: "New topic" });
  expect(within(dialog).getByLabelText("Type")).toBeTruthy();
  expect(within(dialog).queryByLabelText("View")).toBeNull();
});
