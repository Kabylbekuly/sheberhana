import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ProposalView, RoomMemberView, RoomTopic, TopicDetail } from "@sheberhana/shared";
import { FakeSocket, json, mockApi, sent } from "../../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../../test/legacy-pages.tsx";
import { agent, project } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const R = "/api/projects/1/room";
const T0 = "2026-12-01 10:00:00";
const CONCLUSION = "**Решили:** онбординг тремя шагами\n\n**Отбросили:** тур — долго\n\n**Открыто:** —\n\n**Дальше:** задачи на три экрана";

function topic(over: Partial<RoomTopic> = {}): RoomTopic {
  return {
    id: 4,
    room_id: 1,
    num: 4,
    kind: "discussion",
    title: "Онбординг",
    status: "ideas",
    author: "owner",
    owner: "agent:7",
    brief: "",
    due: "2026-12-03",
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
    code: "T-4",
    ...over,
  };
}

function proposal(over: Partial<ProposalView> = {}): ProposalView {
  return {
    id: 31,
    topic_id: 4,
    num: 3,
    author: "agent:5",
    title: "Три шага вместо тура",
    body: "Показать три экрана",
    pros: "быстро",
    cons: "мало подсказок",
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

const OWNER: RoomMemberView = { id: 1, room_id: 1, kind: "human", agent_id: null, name: "owner", role: "owner", on_duty: false, agent_name: null };

const sys = (id: number, text: string) => ({
  id,
  room_id: 1,
  topic_id: 4,
  author: "system",
  author_role: null,
  text,
  kind: "system",
  reply_to: null,
  source: "site",
  external_id: null,
  run_id: null,
  attachments: [],
  created: T0,
  mentions: [],
});

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(t: RoomTopic, proposals: ProposalView[], extra: Record<string, unknown> = {}) {
  const detail: TopicDetail = { topic: t, proposals, tasks: [], links: [] };
  return mockApi({
    "GET /api/health": HEALTH,
    // владелец: без ответа /api/me чат не показывает владельческих кнопок (SPR-50-WEB-ROOM_ACTOR)
    "GET /api/me": { actor: { kind: "owner", user_id: 1, name: "owner" }, user: null, projects: [] },
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/agents": [agent({ id: 5, name: "ann", model: "sonnet" })],
    [`GET ${R}`]: { room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 }, members: [OWNER], counts: [] },
    [`GET ${R}/topics`]: [t],
    [`GET ${R}/messages`]: { messages: [], next_before: null },
    [`GET ${R}/topics/4`]: detail,
    [`GET ${R}/messages?topic=4`]: {
      messages: [sys(1, "статус: open → ideas"), sys(2, "раунд 1 · слово: @аналитик · предложений: 0"), sys(3, "раунд 2 · слово: @лид · предложений: 1")],
      next_before: null,
    },
    ...extra,
  });
}

const card = () => screen.findByRole("complementary", { name: "Карточка T-4" });

test("предложения: заголовок, суть, плюсы/минусы, счёт людей и отдельно агентов, статусы; ход с раундом", async () => {
  api(topic(), [
    proposal({
      votes: [
        { proposal_id: 31, voter: "owner", value: 1, reason: null, voter_kind: "human" },
        { proposal_id: 31, voter: "agent:6", value: -1, reason: "мало подсказок новичкам", voter_kind: "agent" },
      ],
      score: { for: 1, against: 0 },
      agent_score: { for: 2, against: 1 },
    }),
    proposal({ id: 32, num: 4, title: "Тур по экранам", status: "merged", merged_into: 31 }),
    proposal({ id: 33, num: 5, title: "Видео", status: "rejected", reason: "дорого" }),
  ]);
  renderAt("/p/1/room/4");
  const c = await card();
  const list = within(c).getByRole("region", { name: "Предложения" });
  const p3 = within(list).getByRole("listitem", { name: "П-3" });
  expect(p3.textContent).toContain("Три шага вместо тура");
  expect(p3.textContent).toContain("Показать три экрана");
  expect(p3.textContent).toContain("Плюсы: быстро");
  expect(p3.textContent).toContain("Минусы: мало подсказок");
  expect(p3.querySelector("[data-part=score-people]")!.textContent).toBe("люди: 👍 1 · 👎 0");
  expect(p3.querySelector("[data-part=score-agents]")!.textContent).toBe("агенты: 👍 2 · 👎 1");
  expect(p3.textContent).toContain("мало подсказок новичкам");
  expect(within(p3).getByRole("button", { name: "👍 За" }).getAttribute("aria-pressed")).toBe("true");
  expect(within(list).getByRole("listitem", { name: "П-4" }).querySelector("[data-part=proposal-status]")!.textContent).toBe("объединено в П-3");
  expect(within(list).getByRole("listitem", { name: "П-5" }).textContent).toContain("отброшено: дорого");
  // за закрытые предложения не голосуют
  expect(within(within(list).getByRole("listitem", { name: "П-5" })).queryByRole("button")).toBeNull();

  const progress = within(c).getByRole("region", { name: "Ход обсуждения" });
  await waitFor(() => expect(progress.querySelector("[data-part=round]")!.textContent).toBe("Раунд 2 из 12"));
  expect(progress.querySelector("[aria-current=step]")!.textContent).toContain("идеи");
  expect(within(progress).queryByRole("button", { name: /Пауза/ })).toBeNull();
  expect(within(progress).getByRole("button", { name: "Отложить…" })).toBeTruthy();
});

test("голос: 👍 сразу, 👎 — только с причиной", async () => {
  const user = userEvent.setup();
  const { calls } = api(topic(), [proposal()], { [`POST ${R}/proposals/31/vote`]: () => json(proposal()) });
  renderAt("/p/1/room/4");
  const p3 = within(await card()).getByRole("listitem", { name: "П-3" });

  await user.click(within(p3).getByRole("button", { name: "👍 За" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/proposals/31/vote`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/proposals/31/vote`)[0]!.body).toEqual({ value: 1 });

  await user.click(within(p3).getByRole("button", { name: "👎 Против…" }));
  const dialog = await screen.findByRole("dialog");
  // без причины не отправляется
  await user.click(within(dialog).getByRole("button", { name: "Голосовать против" }));
  expect(await within(dialog).findByText("Заполните поле")).toBeTruthy();
  expect(sent(calls, "POST", `${R}/proposals/31/vote`)).toHaveLength(1);
  await user.type(within(dialog).getByLabelText("Почему против", { exact: false }), "долго делать");
  await user.click(within(dialog).getByRole("button", { name: "Голосовать против" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/proposals/31/vote`)).toHaveLength(2));
  expect(sent(calls, "POST", `${R}/proposals/31/vote`)[1]!.body).toEqual({ value: -1, reason: "долго делать" });
});

test("«Предложить» отправляет форму предложения", async () => {
  const user = userEvent.setup();
  const { calls } = api(topic(), [], { [`POST ${R}/topics/4/proposals`]: () => json(proposal(), 201) });
  renderAt("/p/1/room/4");
  const c = await card();
  expect(within(c).getByText("Предложений пока нет.")).toBeTruthy();
  await user.click(within(c).getByRole("button", { name: "Предложить" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Заголовок", { exact: false }), "Три шага");
  await user.type(within(dialog).getByLabelText("Суть"), "три экрана");
  await user.type(within(dialog).getByLabelText("Плюсы"), "быстро");
  await user.click(within(dialog).getByRole("button", { name: "Предложить" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/4/proposals`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/topics/4/proposals`)[0]!.body).toEqual({ title: "Три шага", body: "три экрана", pros: "быстро", cons: "" });
});

test("вывод: четыре блока; «Принять» с каждым вариантом зовёт accept с нужным next", async () => {
  const user = userEvent.setup();
  const t = topic({ status: "conclusion", conclusion: CONCLUSION });
  for (const [label, next] of [
    ["Создать задачи", "tasks"],
    ["В оркестр", "orchestra"],
    ["Ничего", "none"],
  ] as const) {
    const { calls } = api(t, [], { [`POST ${R}/topics/4/accept`]: () => json({ ...t, status: "accepted", decision_num: 2 }) });
    renderAt("/p/1/room/4");
    const block = within(await card()).getByRole("region", { name: "Вывод" });
    expect(block.querySelector("[data-part=conclusion-decided]")!.textContent).toBe("Решилионбординг тремя шагами");
    expect(block.querySelector("[data-part=conclusion-rejected]")!.textContent).toBe("Отбросилитур — долго");
    expect(block.querySelector("[data-part=conclusion-open]")!.textContent).toBe("Открыто—");
    expect(block.querySelector("[data-part=conclusion-next]")!.textContent).toBe("Дальшезадачи на три экрана");
    await user.click(within(block).getByRole("button", { name: "Принять" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: label }));
    await user.click(within(dialog).getByRole("button", { name: "Принять вывод" }));
    await waitFor(() => expect(sent(calls, "POST", `${R}/topics/4/accept`)).toHaveLength(1));
    expect(sent(calls, "POST", `${R}/topics/4/accept`)[0]!.body).toEqual({ next });
    cleanup();
    vi.unstubAllGlobals();
  }
});

test("«Доработать…» отправляет комментарий", async () => {
  const user = userEvent.setup();
  const t = topic({ status: "conclusion", conclusion: CONCLUSION });
  const { calls } = api(t, [], { [`POST ${R}/topics/4/rework`]: () => json({ ...t, status: "ideas" }) });
  renderAt("/p/1/room/4");
  const block = within(await card()).getByRole("region", { name: "Вывод" });
  await user.click(within(block).getByRole("button", { name: "Доработать…" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Что доработать", { exact: false }), "добавьте мобильный вариант");
  await user.click(within(dialog).getByRole("button", { name: "Вернуть на доработку" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/4/rework`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/topics/4/rework`)[0]!.body).toEqual({ comment: "добавьте мобильный вариант" });
});

test("«Отложить…» отправляет причину", async () => {
  const user = userEvent.setup();
  const t = topic();
  const { calls } = api(t, [], { [`POST ${R}/topics/4/drop`]: () => json({ ...t, status: "dropped" }) });
  renderAt("/p/1/room/4");
  const progress = within(await card()).getByRole("region", { name: "Ход обсуждения" });
  await user.click(within(progress).getByRole("button", { name: "Отложить…" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Почему откладываем", { exact: false }), "не время");
  await user.click(within(dialog).getByRole("button", { name: "Отложить" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/4/drop`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/topics/4/drop`)[0]!.body).toEqual({ reason: "не время" });
});

test("после «Принять» — ссылки на решение в базе и на план; кнопок вывода и голосов нет", async () => {
  api(topic({ status: "accepted", conclusion: CONCLUSION, decision_num: 2, plan_id: 9 }), [proposal({ status: "chosen" })]);
  renderAt("/p/1/room/4");
  const c = await card();
  const links = within(c).getByRole("list", { name: "Итог обсуждения" });
  expect(within(links).getByRole("link", { name: "Решение №2" }).getAttribute("href")).toBe("/p/1/kb/decisions/2");
  expect(within(links).getByRole("link", { name: "План №9" }).getAttribute("href")).toBe("/p/1/plans/9");
  expect(within(c).queryByRole("button", { name: "Принять" })).toBeNull();
  expect(within(c).queryByRole("button", { name: "Предложить" })).toBeNull();
  expect(within(c).queryByRole("button", { name: "Отложить…" })).toBeNull();
  expect(within(c).getByRole("listitem", { name: "П-3" }).textContent).toContain("выбрано");
});

test("обращение — без блока обсуждения", async () => {
  api(topic({ kind: "case", code: "BUG-4", status: "signal" }), []);
  renderAt("/p/1/room/4");
  const c = await screen.findByRole("complementary", { name: "Карточка BUG-4" });
  expect(c.querySelector("[data-part=discussion]")).toBeNull();
});
