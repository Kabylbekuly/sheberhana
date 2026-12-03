import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProposalView, RoomMemberView, RoomMessageView, RoomOverview, RoomTopic, TopicDetail } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, sent } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { project } from "../../test/fixtures.ts";
import type { Me } from "../../api.ts";
import { authorInfo } from "./labels.ts";
import { allowedCaseActions, canConcludeTopic, canRetestTopic, displayActor, isRoomOwner, viewerVote } from "./permissions.ts";

// Права вошедшего человека в чате (SPR-50-WEB-ROOM_ACTOR): наблюдатель только читает, участник действует
// от себя, «Принять» / «Доработать» / «Отложить» — автору темы и владельцу, ✓/✗ — автору, тестировщику и владельцу,
// отказ 403 — текстом рядом с кнопкой.

const R = "/api/projects/1/room";
const T0 = "2026-12-01 10:00:00";
const CONCLUSION = "**Решили:** три шага\n\n**Отбросили:** тур\n\n**Открыто:** —\n\n**Дальше:** задачи";
const READ_ONLY_HINT = "Вы наблюдатель: читаете чат, писать могут участники.";

const OWNER_ME: Me = { actor: { kind: "owner", user_id: 1, name: "owner" }, user: null, projects: [] };

function personMe(id: number, name: string, role: "member" | "viewer"): Me {
  return {
    actor: { kind: "user", user_id: id, name },
    user: { id, name, telegram_user_id: 100 + id, telegram_username: `u${id}`, disabled: false, created: T0, is_owner: false },
    projects: [{ id: 1, name: "alpha", role }],
  };
}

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

function proposal(over: Partial<ProposalView> = {}): ProposalView {
  return {
    id: 31,
    topic_id: 4,
    num: 3,
    author: "agent:5",
    title: "Три шага",
    body: "Три экрана",
    pros: "быстро",
    cons: "",
    status: "open",
    merged_into: null,
    reason: null,
    created: T0,
    votes: [],
    score: { for: 0, against: 0 },
    agent_score: { for: 0, against: 0 },
    ...over,
  };
}

let nextId = 200;
function msg(over: Partial<RoomMessageView> = {}): RoomMessageView {
  return {
    id: nextId++,
    room_id: 1,
    topic_id: null,
    author: "owner",
    author_role: null,
    text: "сообщение",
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

const ANYA: RoomMemberView = { id: 2, room_id: 1, kind: "human", agent_id: null, name: "Аня", role: "analyst", on_duty: false, agent_name: null };
const GLEB: RoomMemberView = { id: 3, room_id: 1, kind: "human", agent_id: null, name: "Глеб", role: "dev", on_duty: false, agent_name: null };
const VERA: RoomMemberView = { id: 4, room_id: 1, kind: "human", agent_id: null, name: "Вера", role: "tester", on_duty: false, agent_name: null };
const BORYA: RoomMemberView = { id: 5, room_id: 1, kind: "human", agent_id: null, name: "Боря", role: "tester", on_duty: false, agent_name: null };

function overview(members: RoomMemberView[] = [ANYA, GLEB, VERA, BORYA]): RoomOverview {
  return {
    room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 },
    members,
    counts: [],
  };
}

const detail = (t: RoomTopic, proposals: ProposalView[] = []): TopicDetail => ({ topic: t, proposals, tasks: [], links: [] });

function personApi(me: Me, extra: Record<string, unknown> = {}, topics: RoomTopic[] = [], general: RoomMessageView[] = []) {
  return mockApi({
    "GET /api/me": me,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    [`GET ${R}`]: overview(),
    [`GET ${R}/topics`]: topics,
    [`GET ${R}/messages`]: { messages: general, next_before: null },
    ...extra,
  });
}

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("правила прав и authorInfo: наблюдатель, участник, прототипные ключи не ломают роль", () => {
  const viewerObs = { kind: "person" as const, me: personMe(5, "Боря", "viewer") };
  const viewerAnya = { kind: "person" as const, me: personMe(2, "Аня", "member") };
  const viewerVera = { kind: "person" as const, me: personMe(4, "Вера", "member") };
  const viewerOwner = { kind: "owner" as const, me: OWNER_ME };
  const t = topic({ status: "retest", author: "user:2" });

  // владелец: все действия обращения, ✓/✗ в чужом обращении, вывод любой темы, свой голос по ключу owner
  expect(allowedCaseActions(viewerOwner, 1, t, [])).toEqual(["retest_ok", "retest_fail"]);
  expect(allowedCaseActions(viewerOwner, 1, topic({ status: "signal" }), [])).toEqual(allowedCaseActions(viewerAnya, 1, topic({ status: "signal" }), []));
  expect(allowedCaseActions(viewerOwner, 1, topic({ status: "signal" }), []).length).toBeGreaterThan(0);
  expect(canRetestTopic(viewerOwner, 1, { author: "user:2" }, [])).toBe(true);
  expect(isRoomOwner({ kind: "pending" })).toBe(true);
  expect(viewerVote(proposal({ votes: [{ proposal_id: 31, voter: "owner", value: -1, reason: "дорого", voter_kind: "human" }] }), viewerOwner)).toBe(-1);

  // /api/me упал (owner с me: null) или вход истёк — кто открыл, неизвестно: владельческих прав нет
  const viewerUnknown = { kind: "owner" as const, me: null };
  expect(isRoomOwner(viewerUnknown)).toBe(false);
  expect(isRoomOwner({ kind: "signed-out" })).toBe(false);
  expect(canConcludeTopic(viewerUnknown, 1, { author: "user:2" })).toBe(false);
  expect(canRetestTopic(viewerUnknown, 1, { author: "user:2" }, [VERA])).toBe(false);
  expect(allowedCaseActions(viewerUnknown, 1, t, [VERA])).toEqual([]);
  expect(viewerVote(proposal({ votes: [{ proposal_id: 31, voter: "owner", value: 1, reason: null, voter_kind: "human" }] }), viewerUnknown)).toBeNull();

  // голос из Telegram записан именем — тоже свой
  expect(viewerVote(proposal({ votes: [{ proposal_id: 31, voter: "Аня", value: -1, reason: "долго", voter_kind: "human" }] }), viewerAnya)).toBe(-1);
  expect(viewerVote(proposal({ votes: [{ proposal_id: 31, voter: "Глеб", value: 1, reason: null, voter_kind: "human" }] }), viewerAnya)).toBeNull();

  expect(allowedCaseActions(viewerObs, 1, t, [BORYA])).toEqual([]);
  expect(canConcludeTopic(viewerObs, 1, { author: "user:5" })).toBe(false);
  expect(canRetestTopic(viewerObs, 1, { author: "user:5" }, [BORYA])).toBe(false);

  expect(canConcludeTopic(viewerAnya, 1, { author: "user:2" })).toBe(true);
  expect(canConcludeTopic(viewerAnya, 1, { author: "Аня" })).toBe(true);
  expect(canConcludeTopic(viewerAnya, 1, { author: "owner" })).toBe(false);
  expect(canConcludeTopic(viewerOwner, 1, { author: "user:2" })).toBe(true);

  expect(allowedCaseActions(viewerAnya, 1, t, [ANYA, GLEB])).toEqual(["retest_ok", "retest_fail"]);
  expect(allowedCaseActions(viewerVera, 1, t, [ANYA, VERA])).toEqual(["retest_ok", "retest_fail"]);
  expect(allowedCaseActions({ kind: "person", me: personMe(3, "Глеб", "member") }, 1, t, [ANYA, GLEB])).toEqual([]);

  const p = proposal({ votes: [{ proposal_id: 31, voter: "user:2", value: 1, reason: null, voter_kind: "human" }] });
  expect(viewerVote(p, viewerAnya)).toBe(1);
  expect(viewerVote(p, viewerOwner)).toBeNull();
  expect(displayActor("user:2", viewerAnya)).toBe("Аня");
  expect(displayActor("owner", viewerAnya)).toBe("владелец");

  // имена из Object.prototype не подменяют роль и не падают; author_name показывается для user:<id>
  expect(authorInfo({ author: "user:2", author_role: "constructor", author_name: "Аня" }, [], [])).toEqual({
    name: "Аня",
    sub: "constructor",
    agent: false,
  });
});

test("наблюдатель в общем чате не видит форм и кнопок действий, видит подсказку", async () => {
  const t = topic({ num: 12, status: "signal" });
  personApi(personMe(5, "Боря", "viewer"), {}, [t], [msg({ text: "Привет всем" })]);
  renderAt("/p/1/chat");

  expect(await screen.findByText(READ_ONLY_HINT)).toBeTruthy();
  expect(screen.getByText("Привет всем")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Сообщение" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Отправить" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Новая тема" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Сделать темой" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Связать с Telegram" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Участники" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Добавить участников" })).toBeNull();
});

test("наблюдатель в обращении не видит CaseActions и «Согласен / Нет», видит подсказку", async () => {
  const t = topic({ num: 12, status: "triage", author: "user:5" });
  const sys = msg({ topic_id: 12, author: "system", kind: "system", text: "статус: signal → triage" });
  const verdict = msg({
    topic_id: 12,
    author: "agent:5",
    author_role: "analyst",
    kind: "action",
    text: "предложение разбора: not_a_bug\nТак задумано",
  });
  personApi(
    personMe(5, "Боря", "viewer"),
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [sys, verdict], next_before: null },
    },
    [t],
  );
  renderAt("/p/1/room/12");

  expect(await screen.findByText(READ_ONLY_HINT)).toBeTruthy();
  expect(await screen.findByRole("complementary", { name: "Карточка BUG-12" })).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Действия BUG-12" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Создать задачу…" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Согласен" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Нет" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Новая тема" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Сообщение" })).toBeNull();
});

test("наблюдатель в обсуждении читает предложения и вывод без кнопок «Предложить», голосов и «Принять / Доработать / Отложить»", async () => {
  const t = topic({ num: 4, kind: "discussion", status: "conclusion", author: "user:5", conclusion: CONCLUSION });
  personApi(
    personMe(5, "Боря", "viewer"),
    {
      [`GET ${R}/topics/4`]: detail(t, [proposal()]),
      [`GET ${R}/messages?topic=4`]: { messages: [], next_before: null },
    },
    [t],
  );
  renderAt("/p/1/room/4");

  expect(await screen.findByText(READ_ONLY_HINT)).toBeTruthy();
  const card = await screen.findByRole("complementary", { name: "Карточка T-4" });
  expect(within(card).getByText("Три шага")).toBeTruthy();
  expect(within(card).getByText("три шага")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "Предложить" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "👍 За" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "👎 Против…" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "Принять" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "Доработать…" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "Отложить…" })).toBeNull();
});

test("участник видит «Принять», «Доработать…» и «Отложить…» только в своей теме (в чужой — только предложения и голоса)", async () => {
  const anya = personMe(2, "Аня", "member");
  const alien = topic({ num: 4, kind: "discussion", status: "conclusion", author: "owner", conclusion: CONCLUSION });
  const p = proposal({ votes: [{ proposal_id: 31, voter: "user:2", value: 1, reason: null, voter_kind: "human" }], score: { for: 1, against: 0 } });
  personApi(
    anya,
    {
      [`GET ${R}/topics/4`]: detail(alien, [p]),
      [`GET ${R}/messages?topic=4`]: { messages: [], next_before: null },
    },
    [alien],
  );
  renderAt("/p/1/room/4");

  const cardAlien = await screen.findByRole("complementary", { name: "Карточка T-4" });
  await waitFor(() => expect(within(cardAlien).queryByRole("button", { name: "Принять" })).toBeNull());
  expect(within(cardAlien).queryByRole("button", { name: "Доработать…" })).toBeNull();
  expect(within(cardAlien).queryByRole("button", { name: "Отложить…" })).toBeNull();
  // но в чужом обсуждении участник может предлагать и голосовать; свой голос подсвечен
  expect(within(cardAlien).getByRole("button", { name: "Предложить" })).toBeTruthy();
  expect(within(cardAlien).getByRole("button", { name: "👍 За" }).getAttribute("aria-pressed")).toBe("true");

  cleanup();
  vi.unstubAllGlobals();

  // своя тема (создана на сайте: author = user:2)
  const own = topic({ num: 5, kind: "discussion", status: "conclusion", author: "user:2", conclusion: CONCLUSION });
  const { calls } = personApi(
    anya,
    {
      [`GET ${R}/topics/5`]: detail(own),
      [`GET ${R}/messages?topic=5`]: { messages: [], next_before: null },
      [`POST ${R}/topics/5/accept`]: () => json({ ...own, status: "accepted", decision_num: 1 }),
    },
    [own],
  );
  const user = userEvent.setup();
  renderAt("/p/1/room/5");

  const cardOwn = await screen.findByRole("complementary", { name: "Карточка T-5" });
  expect(within(cardOwn).getByText("Аня")).toBeTruthy();
  expect(within(cardOwn).getByRole("button", { name: "Принять" })).toBeTruthy();
  expect(within(cardOwn).getByRole("button", { name: "Доработать…" })).toBeTruthy();
  expect(within(cardOwn).getByRole("button", { name: "Отложить…" })).toBeTruthy();
  await user.click(within(cardOwn).getByRole("button", { name: "Принять" }));
  const dialog = await screen.findByRole("dialog", { name: "Принять вывод T-5" });
  await user.click(within(dialog).getByRole("button", { name: "Принять вывод" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/5/accept`)).toHaveLength(1));

  cleanup();
  vi.unstubAllGlobals();

  // своя тема из Telegram (подписана именем)
  const fromTg = topic({ num: 6, kind: "discussion", status: "conclusion", author: "Аня", conclusion: CONCLUSION });
  personApi(
    anya,
    {
      [`GET ${R}/topics/6`]: detail(fromTg),
      [`GET ${R}/messages?topic=6`]: { messages: [], next_before: null },
    },
    [fromTg],
  );
  renderAt("/p/1/room/6");
  const cardTg = await screen.findByRole("complementary", { name: "Карточка T-6" });
  expect(within(cardTg).getByRole("button", { name: "Принять" })).toBeTruthy();
});

test("✓/✗ перепроверки: чужой участник без роли tester не видит; автор и тестировщик комнаты видят", async () => {
  const t = topic({ num: 12, status: "retest", author: "user:2" });
  const sys = msg({ topic_id: 12, author: "system", kind: "system", text: "статус: fixing → retest" });

  // Глеб (dev, не автор) — кнопок перепроверки нет ни в карточке, ни в ленте
  personApi(
    personMe(3, "Глеб", "member"),
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [sys], next_before: null },
    },
    [t],
  );
  renderAt("/p/1/room/12");
  await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "✓ Работает" })).toBeNull());
  expect(screen.queryByRole("button", { name: "✗ Не работает…" })).toBeNull();

  cleanup();
  vi.unstubAllGlobals();

  // Аня (автор, роль analyst) — видит ✓/✗
  personApi(
    personMe(2, "Аня", "member"),
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [sys], next_before: null },
    },
    [t],
  );
  renderAt("/p/1/room/12");
  const cardAnya = await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  expect(within(cardAnya).getByRole("button", { name: "✓ Работает" })).toBeTruthy();
  expect(within(cardAnya).getByRole("button", { name: "✗ Не работает…" })).toBeTruthy();

  cleanup();
  vi.unstubAllGlobals();

  // Вера (роль tester в комнате, не автор) — видит ✓/✗
  personApi(
    personMe(4, "Вера", "member"),
    {
      [`GET ${R}/topics/12`]: detail(t),
      [`GET ${R}/messages?topic=12`]: { messages: [sys], next_before: null },
    },
    [t],
  );
  renderAt("/p/1/room/12");
  const cardVera = await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  expect(within(cardVera).getByRole("button", { name: "✓ Работает" })).toBeTruthy();
  expect(within(cardVera).getByRole("button", { name: "✗ Не работает…" })).toBeTruthy();
});

test("«Мои темы» для вошедшего участника запрашивает ?mine=1 и показывает его темы", async () => {
  const anyaTopic = topic({ num: 12, author: "user:2", title: "Анина ошибка" });
  const alienTopic = topic({ num: 13, author: "owner", title: "Чужая ошибка" });
  const { calls } = personApi(
    personMe(2, "Аня", "member"),
    { [`GET ${R}/topics?mine=1`]: [anyaTopic] },
    [anyaTopic, alienTopic],
  );
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  await screen.findByRole("link", { name: /Чужая ошибка/ });
  await user.click(screen.getByRole("switch", { name: "Мои" }));
  await waitFor(() => expect(calls.some((c) => c.url === `${R}/topics?mine=1`)).toBe(true));
  await waitFor(() => expect(screen.queryByRole("link", { name: /Чужая ошибка/ })).toBeNull());
  expect(screen.getByRole("link", { name: /Анина ошибка/ })).toBeTruthy();
});

test("ответ 403 показывается текстом под кнопкой (обращение, голос и вывод)", async () => {
  const user = userEvent.setup();

  // 1) 403 на кнопке обращения (CaseActions)
  const kase = topic({ num: 12, status: "signal", author: "user:2" });
  personApi(
    personMe(3, "Глеб", "member"),
    {
      [`GET ${R}/topics/12`]: detail(kase),
      [`GET ${R}/messages?topic=12`]: { messages: [], next_before: null },
      [`POST ${R}/topics/12/case`]: () => json({ error: "forbidden", message: "user:3 не участник комнаты 1" }, 403),
    },
    [kase],
  );
  renderAt("/p/1/room/12");
  const group = await screen.findByRole("group", { name: "Действия BUG-12" });
  await user.click(within(group).getByRole("button", { name: "Взять в разбор" }));
  const caseAlert = await within(group).findByRole("alert");
  expect(caseAlert.textContent).toContain("user:3 не участник комнаты 1");

  cleanup();
  vi.unstubAllGlobals();

  // 2) 403 на кнопке голоса в обсуждении (Proposals)
  const disc = topic({ num: 4, kind: "discussion", status: "conclusion", author: "user:2", conclusion: CONCLUSION });
  personApi(
    personMe(2, "Аня", "member"),
    {
      [`GET ${R}/topics/4`]: detail(disc, [proposal()]),
      [`GET ${R}/messages?topic=4`]: { messages: [], next_before: null },
      [`POST ${R}/proposals/31/vote`]: () => json({ error: "forbidden", message: "наблюдатель проекта может только читать" }, 403),
      [`POST ${R}/topics/4/accept`]: () =>
        json({ error: "forbidden", message: "T-4: вывод принимает, дорабатывает и снимает автор темы или владелец" }, 403),
    },
    [disc],
  );
  renderAt("/p/1/room/4");
  const voteGroup = await screen.findByRole("group", { name: "Голос за П-3" });
  await user.click(within(voteGroup).getByRole("button", { name: "👍 За" }));
  const voteAlert = await within(voteGroup).findByRole("alert");
  expect(voteAlert.textContent).toContain("наблюдатель проекта может только читать");

  // 3) 403 на «Принять» — виден в окне и остаётся под кнопкой после закрытия
  const conclusionGroup = screen.getByRole("group", { name: "Вывод T-4" });
  await user.click(within(conclusionGroup).getByRole("button", { name: "Принять" }));
  const dialog = await screen.findByRole("dialog", { name: "Принять вывод T-4" });
  await user.click(within(dialog).getByRole("button", { name: "Принять вывод" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("автор темы или владелец");
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  expect((await within(conclusionGroup).findByRole("alert")).textContent).toContain("автор темы или владелец");
});

test("ответ 403 на «Доработать…» виден в окне и остаётся под кнопками вывода", async () => {
  const user = userEvent.setup();
  const disc = topic({ num: 4, kind: "discussion", status: "conclusion", author: "user:2", conclusion: CONCLUSION });
  const { calls } = personApi(
    personMe(2, "Аня", "member"),
    {
      [`GET ${R}/topics/4`]: detail(disc),
      [`GET ${R}/messages?topic=4`]: { messages: [], next_before: null },
      [`POST ${R}/topics/4/rework`]: () => json({ error: "forbidden", message: "T-4: доработку просит автор темы или владелец" }, 403),
    },
    [disc],
  );
  renderAt("/p/1/room/4");
  const conclusionGroup = await screen.findByRole("group", { name: "Вывод T-4" });
  expect(within(conclusionGroup).queryByRole("alert")).toBeNull();
  await user.click(within(conclusionGroup).getByRole("button", { name: "Доработать…" }));
  const dialog = await screen.findByRole("dialog", { name: "Доработать T-4" });
  await user.type(within(dialog).getByLabelText("Что доработать", { exact: false }), "добавьте мобильный вариант");
  await user.click(within(dialog).getByRole("button", { name: "Вернуть на доработку" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/4/rework`)).toHaveLength(1));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("доработку просит автор темы или владелец");
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect((await within(conclusionGroup).findByRole("alert")).textContent).toContain("доработку просит автор темы или владелец");
});

test("участник открывает «Участники» на чтение: агенты без правки, без «Людей», «Закрыть» вместо «Сохранить»", async () => {
  const agent: RoomMemberView = { id: 9, room_id: 1, kind: "agent", agent_id: 7, name: "agent:7", role: "analyst", on_duty: true, agent_name: "Аналитик-7" };
  const { calls } = personApi(personMe(2, "Аня", "member"), {
    [`GET ${R}`]: overview([ANYA, agent]),
    [`GET ${R}/duty`]: { now: T0, shifts: [], members: [], chain: {} },
  });
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  const open = await screen.findByRole("button", { name: "Участники" });
  await waitFor(() => expect(open.hasAttribute("disabled")).toBe(false));
  await user.click(open);
  const dialog = await screen.findByRole("dialog", { name: "Участники" });

  const list = within(dialog).getByRole("list", { name: "Агенты чата" });
  expect(within(list).getByText("Аналитик-7")).toBeTruthy();
  expect(within(dialog).queryByRole("checkbox", { name: /^Дежурный:/ })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /^Убрать Аналитик-7/ })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Добавить" })).toBeNull();
  expect(within(dialog).queryByRole("region", { name: "Люди" })).toBeNull();
  expect(within(dialog).getByRole("region", { name: "Дежурства" })).toBeTruthy();
  expect(within(dialog).queryByRole("button", { name: "Сохранить" })).toBeNull();
  // список агентов (/api/agents) — только владельцу, человек его не запрашивает
  expect(calls.some((c) => c.url.startsWith("/api/agents"))).toBe(false);

  await user.click(within(dialog).getAllByRole("button", { name: "Закрыть" }).at(-1)!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent(calls, "PUT", `${R}/members`)).toHaveLength(0);
});
