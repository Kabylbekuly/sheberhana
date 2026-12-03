import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApplySplitBodySchema,
  CaseActionResultSchema,
  CaseActionSchema,
  ConclusionPartsSchema,
  DEFAULT_DIGEST_SETTINGS,
  DIGEST_KINDS,
  DigestPreviewBodySchema,
  DigestPreviewSchema,
  DigestSettingsPatchSchema,
  DiscussionMergeActionSchema,
  DiscussionRejectActionSchema,
  DiscussionVoteActionSchema,
  DutyShiftBodySchema,
  MyWaitingSchema,
  ProposeSplitSchema,
  ReadRemindersResultSchema,
  ReadRemindersSchema,
  RoomDigestViewSchema,
  SPLIT_MAX,
  SplitResultSchema,
  SplitViewSchema,
  discussionRolesActionSchema,
} from "../src/index.ts";

// Схемы тел и ответов маршрутов чата в общем пакете (SPR-50-SERVER-ROOM_SCHEMAS_SHARED): образцы — из тестов API
// сервиса (api-rooms-case, api-rooms-assign, api-my-waiting, api-rooms-digest).

const topic = {
  id: 5,
  room_id: 2,
  num: 3,
  kind: "case",
  title: "Баг",
  status: "fixing",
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
  created: "2026-12-01 10:00:00",
  updated: "2026-12-01 10:00:00",
  closed: null,
  code: "BUG-3",
};

const firstIssue = (r: { success: boolean; error?: { issues: { code: string; path: PropertyKey[]; message: string; keys?: string[] }[] } }) => {
  assert.equal(r.success, false);
  return r.error!.issues[0]!;
};

const issue = (r: Parameters<typeof firstIssue>[0]) => {
  const i = firstIssue(r);
  return { path: i.path.join("."), message: i.message };
};

test("обращение: тела действий из тестов API разбираются, задача по умолчанию с пустым body", () => {
  for (const body of [
    { action: "take" },
    { action: "retest_ok" },
    { action: "reopen" },
    { action: "retest_fail", what: "всё так же" },
    { action: "duplicate", of: 1 },
    { action: "need_info", question: "какая версия?" },
    { action: "not_a_bug", reason: "так задумано" },
  ]) {
    assert.deepEqual(CaseActionSchema.parse(body), body);
  }
  assert.deepEqual(CaseActionSchema.parse({ action: "task", title: " Починить " }), { action: "task", title: "Починить", body: "" });
  assert.deepEqual(CaseActionSchema.parse({ action: "task", title: "Починить сохранение", body: "кнопка", area: "web", scope: ["app/web/src/pages/Profile*"] }), {
    action: "task",
    title: "Починить сохранение",
    body: "кнопка",
    area: "web",
    scope: ["app/web/src/pages/Profile*"],
  });
});

test("обращение: неверные тела — та же причина, что ловит маршрут (400)", () => {
  assert.equal(issue(CaseActionSchema.safeParse({ action: "fly" })).path, "action");
  assert.equal(issue(CaseActionSchema.safeParse({ action: "need_info", question: "  " })).path, "question");
  assert.deepEqual(issue(CaseActionSchema.safeParse({ action: "task", title: "x", area: "веб" })), { path: "area", message: "область — латиница A-Z" });
  assert.equal(issue(CaseActionSchema.safeParse({ action: "duplicate", of: 0 })).path, "of");
});

test("обращение: ответ — тема, задача или null, переоткрытие или null", () => {
  const withTask = CaseActionResultSchema.parse({ topic, task: { id: "SPR-1-WEB-X", title: "Починить", status: "draft" }, reopened: null });
  assert.equal(withTask.task!.status, "draft");
  assert.equal(withTask.reopened, null);

  const empty = CaseActionResultSchema.parse({ topic, task: null, reopened: null });
  assert.equal(empty.task, null);
  assert.equal(empty.reopened, null);

  const reopened = CaseActionResultSchema.parse({ topic, task: null, reopened: { ...topic, id: 6, num: 4, code: "BUG-4" } });
  assert.equal(reopened.reopened!.code, "BUG-4");

  assert.equal(issue(CaseActionResultSchema.safeParse({ topic, task: null })).path, "reopened");
  assert.equal(issue(CaseActionResultSchema.safeParse({ topic, task: "SPR-1-WEB-X", reopened: null })).path, "task");
  assert.equal(issue(CaseActionResultSchema.safeParse({ topic, task: { id: "SPR-1-WEB-X", status: "draft" }, reopened: null })).path, "task.title");
});

test("раскладка: пункты из тестов API получают значения по умолчанию; потолок пунктов SPLIT_MAX", () => {
  const items = [
    { title: "Починить куку сессии", kind: "ai", scope: ["app/server/src/api/login.ts"], area: "SERVER" },
    { title: "Проверить на телефоне", kind: "human", assignee: { name: "Боб" } },
  ];
  const body = ApplySplitBodySchema.parse({ items, split_id: 4 });
  assert.equal(body.publish, false);
  assert.equal(body.split_id, 4);
  assert.deepEqual(body.items[1], { title: "Проверить на телефоне", body: "", kind: "human", scope: [], assignee: { name: "Боб" } });
  assert.deepEqual(body.items[0]!.assignee, {});
  assert.equal(ApplySplitBodySchema.parse({ items, publish: true }).publish, true);

  assert.equal(issue(ApplySplitBodySchema.safeParse({ items: [] })).path, "items");
  const many = Array.from({ length: SPLIT_MAX + 1 }, (_, i) => ({ title: `п${i}`, kind: "ai" }));
  assert.equal(issue(ApplySplitBodySchema.safeParse({ items: many })).path, "items");
  assert.equal(ApplySplitBodySchema.safeParse({ items: many.slice(0, SPLIT_MAX) }).success, true);
  assert.equal(issue(ApplySplitBodySchema.safeParse({ items: [{ title: "x", kind: "robot" }] })).path, "items.0.kind");

  const proposed = ProposeSplitSchema.parse({ items });
  assert.equal(proposed.analysis, "");
});

test("раскладка: ответы GET и POST …/split", () => {
  assert.deepEqual(SplitViewSchema.parse({ split: null, can_apply: false }), { split: null, can_apply: false });
  const view = SplitViewSchema.parse({
    split: { id: 1, author: "agent:1", analysis: "", items: [{ title: "x", kind: "ai" }], status: "open", created: "2026-12-01 10:00:00" },
    can_apply: true,
  });
  assert.deepEqual(view.split!.items[0]!.scope, []);
  assert.equal(issue(SplitViewSchema.safeParse({ split: { ...view.split, status: "done" }, can_apply: true })).path, "split.status");
  const res = SplitResultSchema.parse({
    topic,
    tasks: [
      { id: "SPR-1-SERVER-A", title: "a", status: "new", kind: "ai", assignee_user_id: null },
      { id: "SPR-1-OPS-B", title: "b", status: "new", kind: "human", assignee_user_id: 3 },
    ],
  });
  assert.deepEqual(
    res.tasks.map((t) => [t.kind, t.assignee_user_id]),
    [
      ["ai", null],
      ["human", 3],
    ],
  );
});

test("дежурство: смена из теста API, weekly по умолчанию false, кривое время — отказ", () => {
  const shift = DutyShiftBodySchema.parse({ role: "dev", member_id: 2, from: "2026-11-30 00:00:00", weekly: true });
  assert.equal(shift.weekly, true);
  assert.equal(DutyShiftBodySchema.parse({ role: "dev", member_id: 2, from: "2026-11-30 00:00:00" }).weekly, false);
  assert.equal(issue(DutyShiftBodySchema.safeParse({ role: "dev", member_id: 2, from: "30.11.2026" })).path, "from");
  assert.equal(issue(DutyShiftBodySchema.safeParse({ role: "boss", member_id: 2, from: "2026-11-30 00:00:00" })).path, "role");
});

test("«Ждёт меня»: ответ разбирается, тело отметки прочитанного — пустое или up_to", () => {
  const w = MyWaitingSchema.parse({
    user: { id: 2, name: "Аня", owner: false },
    items: [
      {
        kind: "retest",
        project_id: 1,
        project_name: "p",
        topic_num: 3,
        task_id: null,
        title: "Баг",
        text: "ждёт вашей перепроверки",
        since: "2026-12-01 10:00:00",
        deadline: "2026-12-01 14:00:00",
        overdue: true,
        stage: 1,
        who: ["Аня"],
        mine: true,
        link: "/projects/1/chat/3",
      },
    ],
    reminders: [{ id: 1, project_id: 1, stage: 1, text: "t", link: "/", channel: "site", sent: "2026-12-01 14:00:00", read: false }],
    unread: 1,
  });
  assert.equal("attention" in w, false);
  const attentionItem = {
    kind: "room_waiting" as const,
    project_id: 1,
    project_name: "p",
    task_id: null,
    title: "Баг",
    text: "ждёт перепроверки",
    time: "2026-12-01 10:00:00",
    who: "Аня",
    room_waiting: "retest" as const,
    topic_num: 3,
    room_link: "/p/1/room/3",
  };
  const ownerWaiting = MyWaitingSchema.parse({ ...w, user: { id: 1, name: "Владелец", owner: true }, attention: [attentionItem] });
  assert.equal(ownerWaiting.attention?.length, 1);
  assert.equal(ownerWaiting.attention![0]!.room_waiting, "retest");
  assert.equal(issue(MyWaitingSchema.safeParse({ ...w, attention: [{ ...attentionItem, kind: "unknown" }] })).path, "attention.0.kind");
  assert.equal(issue(MyWaitingSchema.safeParse({ ...w, items: [{ ...w.items[0], stage: 4 }] })).path, "items.0.stage");
  assert.equal(issue(MyWaitingSchema.safeParse({ ...w, reminders: [{ ...w.reminders[0], channel: "mail" }] })).path, "reminders.0.channel");

  assert.deepEqual(ReadRemindersSchema.parse(undefined), {});
  assert.deepEqual(ReadRemindersSchema.parse({}), {});
  assert.deepEqual(ReadRemindersSchema.parse({ up_to: 7 }), { up_to: 7 });
  assert.equal(issue(ReadRemindersSchema.safeParse({ up_to: 0 })).path, "up_to");
  assert.deepEqual(ReadRemindersResultSchema.parse({ marked: 2 }), { marked: 2 });
});

test("сводки: правка расписания из тестов API, превью и вид ответа", () => {
  assert.deepEqual(DigestSettingsPatchSchema.parse({ group_cron: "" }), { group_cron: "" });
  assert.deepEqual(DigestSettingsPatchSchema.parse({ owner_cron: " 15 8 * * 1,3,5 " }), { owner_cron: "15 8 * * 1,3,5" });
  assert.match(issue(DigestSettingsPatchSchema.safeParse({ owner_cron: "каждое утро" })).message, /^cron: /);
  const unknownCron = firstIssue(DigestSettingsPatchSchema.safeParse({ month_cron: "" }));
  assert.equal(unknownCron.code, "unrecognized_keys");
  assert.deepEqual(unknownCron.keys, ["month_cron"]);

  assert.deepEqual(DigestPreviewBodySchema.parse({ kind: "owner" }), { kind: "owner" });
  assert.equal(issue(DigestPreviewBodySchema.safeParse({ kind: "month" })).path, "kind");
  const unknownPreview = firstIssue(DigestPreviewBodySchema.safeParse({ kind: "owner", extra: 1 }));
  assert.equal(unknownPreview.code, "unrecognized_keys");
  assert.deepEqual(unknownPreview.keys, ["extra"]);
  assert.deepEqual(DigestPreviewSchema.parse({ kind: "group", text: "неделя" }), { kind: "group", text: "неделя" });
  assert.deepEqual([...DIGEST_KINDS], ["owner", "group"]);

  const view = RoomDigestViewSchema.parse({
    settings: { owner_cron: DEFAULT_DIGEST_SETTINGS.owner_cron, group_cron: "" },
    defaults: DEFAULT_DIGEST_SETTINGS,
    runs: [{ room_id: 1, kind: "owner", slot: "2026-12-01 09:00:00", status: "sent", at: "2026-12-01 09:00:05", note: "" }],
  });
  assert.equal(view.runs[0]!.status, "sent");
  assert.equal(issue(RoomDigestViewSchema.safeParse({ ...view, runs: [{ ...view.runs[0], status: "lost" }] })).path, "runs.0.status");
});

test("действия обсуждения: голос против без причины, роли с потолком, слияние, отказ, вывод", () => {
  assert.deepEqual(DiscussionVoteActionSchema.parse({ num: 1, value: 1 }), { num: 1, value: 1 });
  assert.deepEqual(issue(DiscussionVoteActionSchema.safeParse({ num: 1, value: -1 })), { path: "reason", message: "голос против без причины" });
  assert.deepEqual(DiscussionVoteActionSchema.parse({ num: 1, value: -1, reason: "дорого" }), { num: 1, value: -1, reason: "дорого" });

  const roles = discussionRolesActionSchema(2);
  assert.deepEqual(roles.parse({ roles: ["analyst", "dev"] }), { roles: ["analyst", "dev"] });
  assert.equal(issue(roles.safeParse({ roles: ["analyst", "dev", "tester"] })).path, "roles");
  assert.equal(issue(roles.safeParse({ roles: [] })).path, "roles");

  assert.deepEqual(DiscussionMergeActionSchema.parse({ from: 2, into: 1 }), { from: 2, into: 1 });
  assert.equal(issue(DiscussionRejectActionSchema.safeParse({ num: 1, reason: " " })).path, "reason");

  assert.deepEqual(ConclusionPartsSchema.parse({ decided: " делаем " }), { decided: "делаем", rejected: "", open: "", next: "" });
  assert.equal(issue(ConclusionPartsSchema.safeParse({ decided: "" })).path, "decided");
});
