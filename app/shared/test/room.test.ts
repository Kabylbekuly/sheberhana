import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AuthorKeySchema,
  ESCALATE_AFTER,
  MAX_ATTACHMENTS,
  MAX_MESSAGE_TEXT,
  MAX_TOPIC_TITLE,
  MessageAttachmentsSchema,
  ProposalVoteSchema,
  TOPIC_START_STATUS,
  TopicKindSchema,
  TopicPatchSchema,
  TopicStatusSchema,
  isTopicStatusOf,
  topicCode,
  topicStatuses,
} from "../src/index.ts";

test("правка темы: только свои ключи, числа целые > 0 или null, пределы длины", () => {
  const ok = (p: unknown) => TopicPatchSchema.safeParse(p).success;
  assert.equal(ok({}), true);
  assert.equal(ok({ plan_id: 1, orchestra_id: null, decision_num: 2 }), true);
  assert.equal(ok({ title: "x".repeat(MAX_TOPIC_TITLE) }), true);
  assert.equal(ok({ conclusion: "x".repeat(MAX_MESSAGE_TEXT) }), true);
  for (const bad of [
    { status: "accepted" },
    { room_id: 1 },
    { plan_id: "1" },
    { plan_id: 1.5 },
    { orchestra_id: 0 },
    { decision_num: -3 },
    { title: null },
    { title: "  " },
    { title: "x".repeat(MAX_TOPIC_TITLE + 1) },
    { brief: null },
    { brief: "x".repeat(MAX_MESSAGE_TEXT + 1) },
    { owner: "x".repeat(MAX_TOPIC_TITLE + 1) },
    { severity: 5 },
  ]) {
    assert.equal(ok(bad), false, JSON.stringify(bad));
  }
  assert.equal(TopicPatchSchema.parse({ title: "  t  " }).title, "t");
});

test("вложение: ссылка только http(s) или путь от корня; mime не длиннее 100", () => {
  const ok = (url: string) => MessageAttachmentsSchema.safeParse([{ name: "f", url }]).success;
  assert.equal(ok("https://example.com/a"), true);
  assert.equal(ok("http://localhost:4310/x"), true);
  assert.equal(ok("/files/a.png"), true);
  for (const url of ["javascript:alert(1)", "data:image/png;base64,AA", "//evil.example", "/\\evil", "ftp://x", "a.png", ""]) {
    assert.equal(ok(url), false, url);
  }
  assert.equal(MessageAttachmentsSchema.safeParse([{ name: "f", mime: "m".repeat(100) }]).success, true);
  assert.equal(MessageAttachmentsSchema.safeParse([{ name: "f", mime: "m".repeat(101) }]).success, false);
});

test("код темы: BUG-N у обращения, T-N у остальных", () => {
  assert.equal(topicCode({ kind: "case", num: 12 }), "BUG-12");
  assert.equal(topicCode({ kind: "discussion", num: 7 }), "T-7");
  assert.equal(topicCode({ kind: "question", num: 1 }), "T-1");
  assert.equal(topicCode({ kind: "decision", num: 3 }), "T-3");
});

test("статусы видов входят в общий TopicStatusSchema, и общий — ровно их объединение", () => {
  const union = new Set<string>();
  for (const kind of TopicKindSchema.options) {
    for (const s of topicStatuses(kind)) {
      assert.ok(TopicStatusSchema.safeParse(s).success, `${kind}: ${s}`);
      union.add(s);
    }
    assert.ok(isTopicStatusOf(kind, TOPIC_START_STATUS[kind]), `${kind}: начальный статус`);
  }
  assert.deepEqual([...union].sort(), [...TopicStatusSchema.options].sort());
});

test("статус чужого вида не подходит", () => {
  assert.equal(isTopicStatusOf("case", "ideas"), false);
  assert.equal(isTopicStatusOf("question", "dropped"), false);
  assert.equal(isTopicStatusOf("decision", "dropped"), true);
  assert.equal(isTopicStatusOf("case", "нет-такого"), false);
});

test("порог эскалации — 2", () => {
  assert.equal(ESCALATE_AFTER, 2);
});

test("голос: −1 без причины или с пробелами отклоняется, +1 без причины проходит", () => {
  const base = { proposal_id: 1, voter: "owner", voter_kind: "human" as const };
  assert.ok(ProposalVoteSchema.safeParse({ ...base, value: 1, reason: null }).success);
  assert.ok(ProposalVoteSchema.safeParse({ ...base, value: -1, reason: "дорого" }).success);
  for (const reason of [null, "", "   "]) {
    const r = ProposalVoteSchema.safeParse({ ...base, value: -1, reason });
    assert.equal(r.success, false, String(reason));
    assert.deepEqual(r.error!.issues[0]!.path, ["reason"]);
  }
  assert.equal(ProposalVoteSchema.safeParse({ ...base, value: 0, reason: "x" }).success, false);
});

test("вложения: только описание файла, без лишних полей, не больше MAX_ATTACHMENTS", () => {
  assert.equal(MAX_ATTACHMENTS, 10);
  assert.ok(MessageAttachmentsSchema.safeParse([]).success);
  assert.ok(MessageAttachmentsSchema.safeParse([{ name: "a.png", url: "/f/1", mime: "image/png", size: 0 }]).success);
  const ten = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}` }));
  assert.ok(MessageAttachmentsSchema.safeParse(ten).success);
  assert.equal(MessageAttachmentsSchema.safeParse([...ten, { name: "f10" }]).success, false);
  assert.equal(MessageAttachmentsSchema.safeParse([{ name: "a", extra: 1 }]).success, false);
  assert.equal(MessageAttachmentsSchema.safeParse([{ name: "  " }]).success, false);
  assert.equal(MessageAttachmentsSchema.safeParse({ name: "a" }).success, false);
});

test("ключ автора: обрезается, не пустой, не длиннее 100", () => {
  assert.equal(AuthorKeySchema.parse(" owner "), "owner");
  assert.ok(AuthorKeySchema.safeParse("a".repeat(100)).success);
  assert.equal(AuthorKeySchema.safeParse("a".repeat(101)).success, false);
  assert.equal(AuthorKeySchema.safeParse("   ").success, false);
});
