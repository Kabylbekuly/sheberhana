import { test } from "node:test";
import assert from "node:assert/strict";
import { TopicKindSchema, topicStatuses } from "@sheberhana/shared";
import type { TopicKind } from "@sheberhana/shared";
import { canMove, isFinalStatus, nextStatuses } from "../src/rooms/status.ts";

// Разрешённые переходы (attempts = 0) — из замысла docs/TEAM-CHAT.md, выписаны независимо от таблицы в коде.
const ALLOWED: Record<TopicKind, string[]> = {
  case: [
    "signal>triage",
    "triage>waiting",
    "waiting>triage",
    "waiting>closed",
    "triage>fixing",
    "triage>closed",
    "fixing>retest",
    "fixing>escalated",
    "retest>closed",
    "retest>fixing",
    "escalated>fixing",
  ],
  discussion: [
    "open>ideas",
    "ideas>converge",
    "converge>conclusion",
    "conclusion>accepted",
    "conclusion>ideas",
    "open>dropped",
    "ideas>dropped",
    "converge>dropped",
    "conclusion>dropped",
  ],
  question: ["open>answered", "answered>accepted"],
  decision: ["open>accepted", "open>dropped"],
};

test("каждый вид: разрешённые переходы проходят, все прочие пары статусов отклоняются", () => {
  for (const kind of TopicKindSchema.options) {
    const statuses = topicStatuses(kind);
    for (const from of statuses) {
      for (const to of statuses) {
        const want = ALLOWED[kind].includes(`${from}>${to}`);
        assert.equal(canMove(kind, from, to), want, `${kind}: ${from} → ${to}`);
      }
    }
  }
});

test("примеры запрещённых: case signal → retest, discussion ideas → accepted, из accepted никуда", () => {
  assert.equal(canMove("case", "signal", "retest"), false);
  assert.equal(canMove("discussion", "ideas", "accepted"), false);
  assert.equal(canMove("discussion", "accepted", "dropped"), false);
  assert.equal(canMove("case", "closed", "signal"), false);
});

test("статус чужого вида или неизвестный — переходов нет", () => {
  assert.deepEqual(nextStatuses("case", "ideas"), []);
  assert.deepEqual(nextStatuses("question", "dropped"), []);
  assert.equal(canMove("question", "open", "dropped"), false);
  assert.equal(canMove("case", "signal", "ideas"), false);
  assert.deepEqual(nextStatuses("discussion", "нет"), []);
});

test("перепроверка: первая неудача → fixing, вторая (attempts = 1) → escalated вместо fixing (closed остаётся)", () => {
  assert.deepEqual(nextStatuses("case", "retest", 0).sort(), ["closed", "fixing"]);
  assert.equal(canMove("case", "retest", "escalated", 0), false);
  assert.deepEqual(nextStatuses("case", "retest", 1).sort(), ["closed", "escalated"]);
  assert.equal(canMove("case", "retest", "fixing", 1), false);
  assert.equal(canMove("case", "retest", "escalated", 5), true);
  // из escalated и fixing порог не влияет
  assert.equal(canMove("case", "escalated", "fixing", 5), true);
  assert.equal(canMove("case", "fixing", "escalated", 0), true);
});

test("конечные статусы", () => {
  assert.equal(isFinalStatus("case", "closed"), true);
  assert.equal(isFinalStatus("discussion", "accepted"), true);
  assert.equal(isFinalStatus("discussion", "dropped"), true);
  assert.equal(isFinalStatus("discussion", "conclusion"), false);
  assert.equal(isFinalStatus("question", "accepted"), true);
  assert.equal(isFinalStatus("question", "dropped"), false);
});
