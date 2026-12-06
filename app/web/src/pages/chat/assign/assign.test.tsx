import { afterEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomMemberView, RoomOverview, RoomTopic, TopicDetail } from "@sheberhana/shared";
import { json, mockApi, sent } from "../../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../../test/legacy-pages.tsx";
import { agent, project } from "../../../test/fixtures.ts";
import type { SplitView } from "../../../api/room-assign.ts";
import { weeklyQueue } from "../duty/DutySection.tsx";
import { optionLabels, pickOption, selectedValue } from "../../../test/select.ts";

// «Распределить» в карточке обращения и график дежурств в «Участниках» (SPR-46-WEB-HUMAN_ASSIGN).

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const R = "/api/projects/1/room";
const T0 = "2026-12-01 10:00:00";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function topic(over: Partial<RoomTopic> = {}): RoomTopic {
  return {
    id: 12,
    room_id: 1,
    num: 12,
    kind: "case",
    title: "Не работает вход",
    status: "escalated",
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
    attempts: 3,
    reopened_from: null,
    created: T0,
    updated: T0,
    closed: null,
    code: "BUG-12",
    ...over,
  };
}

const OWNER: RoomMemberView = { id: 1, room_id: 1, kind: "human", agent_id: null, name: "owner", role: "owner", on_duty: false, agent_name: null };
const DEV: RoomMemberView = { id: 2, room_id: 1, kind: "agent", agent_id: 5, name: "", role: "dev", on_duty: true, agent_name: "ann" };
const LEAD: RoomMemberView = { id: 3, room_id: 1, kind: "human", agent_id: null, name: "Анна", role: "lead", on_duty: false, agent_name: null };
const TESTER: RoomMemberView = { id: 4, room_id: 1, kind: "human", agent_id: null, name: "Борис", role: "tester", on_duty: false, agent_name: null };
const TESTER2: RoomMemberView = { id: 5, room_id: 1, kind: "human", agent_id: null, name: "Вера", role: "tester", on_duty: false, agent_name: null };

function overview(members: RoomMemberView[] = [OWNER, DEV, LEAD, TESTER, TESTER2]): RoomOverview {
  return { room: { id: 1, project_id: 1, title: "alpha", spend_cap_day: 10, spend_cap_topic: 1, created: T0 }, members, counts: [] };
}

const detail = (t: RoomTopic): TopicDetail => ({ topic: t, proposals: [], tasks: [], links: [] });

const PEOPLE = [
  { user_id: 1, name: "Владелец", role: "owner", disabled: false, added: T0, added_by: null },
  { user_id: 7, name: "Борис", role: "member", disabled: false, added: T0, added_by: 1 },
  { user_id: 8, name: "Гоша", role: "viewer", disabled: false, added: T0, added_by: 1 },
];

const SPLIT: SplitView = {
  can_apply: true,
  split: {
    id: 4,
    author: "agent:6",
    analysis: "Два исправления: кука и проверка на стенде",
    status: "open",
    created: T0,
    items: [
      { title: "Починить куку", body: "сессия теряется", kind: "ai", scope: ["app/server/src/auth/**"], area: "SERVER", assignee: { role: "dev" } },
      { title: "Проверить на стенде", body: "", kind: "human", scope: [], assignee: { role: "tester" } },
    ],
  },
};

function api(t: RoomTopic, extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/agents": [agent({ id: 5, name: "ann", model: "sonnet" })],
    [`GET ${R}`]: overview(),
    [`GET ${R}/topics`]: [t],
    [`GET ${R}/topics/12`]: detail(t),
    [`GET ${R}/messages`]: { messages: [], next_before: null },
    [`GET ${R}/messages?topic=12`]: { messages: [], next_before: null },
    "GET /api/projects/1/members": PEOPLE,
    ...extra,
  });
}

test("«Распределить»: раскладка техлида таблицей, смена исполнителя и вида, удаление пункта — POST split", async () => {
  const t = topic();
  const { calls } = api(t, {
    [`GET ${R}/topics/12/split`]: SPLIT,
    [`POST ${R}/topics/12/split`]: () =>
      json({ topic: { ...t, status: "fixing" }, tasks: [{ id: "SPR-50-SERVER-FIX_COOKIE", title: "Починить куку", status: "new", kind: "ai", assignee_user_id: null }] }, 201),
  });
  const user = userEvent.setup();
  renderAt("/p/1/room/12");
  const card = await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  await user.click(await within(card).findByRole("button", { name: "Распределить" }));
  const dialog = await screen.findByRole("dialog", { name: "Распределить BUG-12" });
  expect(within(dialog).getByText(/Два исправления/)).toBeTruthy();
  const rows = within(dialog).getAllByRole("row").filter((r) => r.dataset.part === "split-item");
  expect(rows).toHaveLength(2);
  expect((within(dialog).getByLabelText("Пункт 1: заголовок") as HTMLInputElement).value).toBe("Починить куку");

  // первый пункт — агенту ann; второй — человеку Борису (участник проекта); правка текста
  await pickOption(user, within(dialog).getByLabelText("Пункт 1: исполнитель"), "agent:5");
  const who2 = within(dialog).getByLabelText("Пункт 2: исполнитель");
  const labels = await optionLabels(user, who2);
  expect(labels).toContain("Борис");
  expect(labels).not.toContain("Гоша"); // наблюдатель
  await pickOption(user, who2, "user:7");
  const title2 = within(dialog).getByLabelText("Пункт 2: заголовок");
  await user.clear(title2);
  await user.type(title2, "Проверить вход на стенде");

  // добавить пункт и удалить его; вид «человек» → «ИИ» сбрасывает исполнителя-человека
  await user.click(within(dialog).getByRole("button", { name: /Добавить пункт/ }));
  await user.type(within(dialog).getByLabelText("Пункт 3: заголовок"), "Лишний");
  await pickOption(user, within(dialog).getByLabelText("Пункт 3: вид"), "human");
  await pickOption(user, within(dialog).getByLabelText("Пункт 3: исполнитель"), "user:7");
  await pickOption(user, within(dialog).getByLabelText("Пункт 3: вид"), "ai");
  expect(selectedValue(within(dialog).getByLabelText("Пункт 3: исполнитель"))).toBe("");
  await user.click(within(dialog).getByRole("button", { name: "Удалить пункт 3" }));

  await user.click(within(dialog).getByRole("checkbox", { name: "ИИ-задачи сразу в работу" }));
  await user.click(within(dialog).getByRole("button", { name: "Создать задачи" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/topics/12/split`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/topics/12/split`)[0]!.body).toEqual({
    split_id: 4,
    publish: true,
    items: [
      { title: "Починить куку", body: "сессия теряется", kind: "ai", scope: ["app/server/src/auth/**"], area: "SERVER", assignee: { agent_id: 5 } },
      { title: "Проверить вход на стенде", body: "", kind: "human", scope: [], assignee: { user_id: 7 } },
    ],
  });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Распределить BUG-12" })).toBeNull());
});

test("участник без роли лида «Распределить» не видит; не escalated — кнопки нет и запроса нет", async () => {
  const t = topic();
  api(t, { [`GET ${R}/topics/12/split`]: { ...SPLIT, can_apply: false } });
  renderAt("/p/1/room/12");
  const card = await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  await waitFor(() => expect(card.querySelector("[data-part=status]")).toBeTruthy());
  // ответ split пришёл, кнопки нет
  await new Promise((r) => setTimeout(r, 50));
  expect(within(card).queryByRole("button", { name: "Распределить" })).toBeNull();
  cleanup();
  vi.unstubAllGlobals();

  const fixing = topic({ status: "fixing" });
  const { calls } = api(fixing);
  renderAt("/p/1/room/12");
  const card2 = await screen.findByRole("complementary", { name: "Карточка BUG-12" });
  expect(within(card2).queryByRole("button", { name: "Распределить" })).toBeNull();
  expect(sent(calls, "GET", `${R}/topics/12/split`)).toHaveLength(0);
});

const DUTY = {
  now: "2026-12-02 11:00:00",
  shifts: [
    { id: 1, room_id: 1, role: "tester", member_id: 4, from: "2026-11-30 00:00:00", to: null, weekly: true, created: T0 },
    { id: 2, room_id: 1, role: "tester", member_id: 5, from: "2026-11-30 00:00:00", to: null, weekly: true, created: T0 },
  ],
  members: [OWNER, DEV, LEAD, TESTER, TESTER2].map(({ agent_name: _a, ...m }) => m),
  chain: {
    tester: [{ kind: "member", member_id: 4, why: "schedule" }, { kind: "owner" }],
    dev: [{ kind: "member", member_id: 2, why: "duty" }, { kind: "owner" }],
    lead: [{ kind: "owner" }],
  },
};

test("дежурства в «Участниках»: кто сейчас, очередь по неделям, срок ответа; смена сохраняется и убирается", async () => {
  const t = topic();
  const { calls } = api(t, {
    [`GET ${R}/topics/12/split`]: { split: null, can_apply: false },
    [`GET ${R}/duty`]: DUTY,
    [`POST ${R}/duty`]: (req: Request) => req.json().then((b: Record<string, unknown>) => json({ id: 3, room_id: 1, created: T0, to: null, ...b }, 201)),
    [`DELETE ${R}/duty/2`]: { ok: true },
  });
  const user = userEvent.setup();
  renderAt("/p/1/chat");
  await user.click(await screen.findByRole("button", { name: /Участники/ }));
  const dialog = await screen.findByRole("dialog", { name: "Участники" });
  const section = await within(dialog).findByRole("region", { name: "Дежурства" });
  const tester = await waitFor(() => {
    const el = section.querySelector<HTMLElement>("[data-role=tester]");
    if (!el) throw new Error("нет роли tester");
    return el;
  });
  expect(tester.querySelector("[data-part=on-duty]")?.textContent).toContain("Борис");
  expect(tester.textContent).toContain("срок ответа: 8 раб. ч");
  expect(tester.querySelector("[data-part=queue]")?.textContent).toBe("очередь: с 30.11 — Борис; с 07.12 — Вера; с 14.12 — Борис; с 21.12 — Вера");
  expect(section.querySelector("[data-role=dev] [data-part=on-duty]")?.textContent).toContain("ann");
  expect(section.querySelector("[data-role=lead] [data-part=on-duty]")?.textContent).toContain("дежурного нет");

  // новая разовая смена лида
  const form = section.querySelector<HTMLElement>("[data-part=duty-form]")!;
  await pickOption(user, within(form).getByLabelText("Роль"), "lead");
  expect((within(form).getByLabelText("Кто дежурит") as HTMLSelectElement).value).toBe("3");
  const from = within(form).getByLabelText("С");
  await user.clear(from);
  await user.type(from, "2026-12-07");
  await user.click(within(form).getByRole("checkbox", { name: "в недельную очередь" }));
  await user.click(within(form).getByRole("button", { name: "Добавить смену" }));
  await waitFor(() => expect(sent(calls, "POST", `${R}/duty`)).toHaveLength(1));
  expect(sent(calls, "POST", `${R}/duty`)[0]!.body).toEqual({ role: "lead", member_id: 3, from: "2026-12-07 00:00:00", weekly: false });
  await waitFor(() => expect(sent(calls, "GET", `${R}/duty`).length).toBeGreaterThan(1));

  await user.click(within(tester).getByRole("button", { name: "Убрать смену: Вера, тестировщик" }));
  await waitFor(() => expect(sent(calls, "DELETE", `${R}/duty/2`)).toHaveLength(1));
});

test("недельная очередь считается от недели самого раннего начала", () => {
  const shifts = [
    { id: 1, room_id: 1, role: "tester" as const, member_id: 4, from: "2026-11-16 00:00:00", to: null, weekly: true, created: T0 },
    { id: 2, room_id: 1, role: "tester" as const, member_id: 5, from: "2026-11-20 00:00:00", to: null, weekly: true, created: T0 },
  ];
  // с недели 16.11 прошло 2 недели — снова первый
  expect(weeklyQueue(shifts, "2026-12-02 09:00:00", 2).map((q) => q.member_id)).toEqual([4, 5]);
  expect(weeklyQueue([], "2026-12-02 09:00:00")).toEqual([]);
});
