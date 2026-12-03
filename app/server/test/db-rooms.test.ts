import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, MAX_ATTACHMENTS, MAX_MESSAGE_TEXT, MAX_TOPIC_TITLE } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import {
  addMember,
  addMessage,
  addProposal,
  createTopic,
  ensureProjectRoom,
  getProjectRoom,
  getProposal,
  getRoom,
  getTopic,
  getTopicByNum,
  linkTopics,
  listMembers,
  listMessages,
  listProposals,
  listTopicLinks,
  listTopics,
  listVotes,
  moveTopic,
  removeMember,
  reopenCase,
  setMemberDuty,
  setProposalStatus,
  updateTopic,
  vote,
} from "../src/db/rooms.ts";
import { DbError } from "../src/db/tx.ts";

const T0 = "2026-12-01 10:00:00";
const T1 = "2026-12-01 11:00:00";
const T2 = "2026-12-01 12:00:00";

function setup(t: { after: (fn: () => void) => void }): { db: DatabaseSync; pid: number; pid2: number } {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 10:00").id;
  const pid2 = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other" }), "2026-12-01 10:00").id;
  return { db, pid, pid2 };
}

function count(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function code(err: unknown): string {
  return err instanceof DbError ? err.code : `не DbError: ${String(err)}`;
}

test("комната проекта создаётся лениво одна; потолки по умолчанию", (t) => {
  const { db, pid, pid2 } = setup(t);
  assert.equal(getProjectRoom(db, pid), undefined);
  const r = ensureProjectRoom(db, pid, "Чат demo", T0);
  assert.equal(r.spend_cap_day, 10);
  assert.equal(r.spend_cap_topic, 1);
  assert.equal(r.title, "Чат demo");
  // повтор не создаёт вторую и не меняет название
  assert.deepEqual(ensureProjectRoom(db, pid, "другое", T1), r);
  assert.notEqual(ensureProjectRoom(db, pid2, "Чат other", T0).id, r.id);
  assert.equal(count(db, "rooms"), 2);
});

test("участники: одна запись на (кто, роль), повтор обновляет on_duty; агент и человек", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const agent = insertAgent(db, { name: "analyst-opus", role: "worker", engine: "claude", allowed_commands: [] });
  const owner = addMember(db, { room_id: room.id, kind: "human", name: "owner", role: "owner" });
  const a1 = addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst", on_duty: true });
  assert.equal(a1.on_duty, true);
  assert.equal(a1.name, "");
  // тот же агент в другой роли — отдельная запись
  const a2 = addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "tester" });
  assert.notEqual(a2.id, a1.id);
  // повтор той же пары: та же запись, on_duty меняется только если задан
  assert.equal(addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst" }).on_duty, true);
  const again = addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst", on_duty: false });
  assert.equal(again.id, a1.id);
  assert.equal(again.on_duty, false);
  assert.equal(addMember(db, { room_id: room.id, kind: "human", name: "owner", role: "owner" }).id, owner.id);
  assert.equal(listMembers(db, room.id).length, 3);
  assert.equal(setMemberDuty(db, room.id, owner.id, true)!.on_duty, true);
  // агент без agent_id, человек без имени и с зарезервированным именем — invalid до записи
  const badMembers: Parameters<typeof addMember>[1][] = [
    { room_id: room.id, kind: "agent", role: "dev" },
    { room_id: room.id, kind: "human", role: "dev" },
    { room_id: room.id, kind: "human", name: "   ", role: "dev" },
    { room_id: room.id, kind: "human", name: "system", role: "dev" },
    { room_id: room.id, kind: "human", name: "agent:7", role: "dev" },
    // регистр не спасает: SYSTEM, System, Agent:7, AGENT:x — тоже зарезервированы
    { room_id: room.id, kind: "human", name: "SYSTEM", role: "dev" },
    { room_id: room.id, kind: "human", name: "System", role: "dev" },
    { room_id: room.id, kind: "human", name: "Agent:7", role: "dev" },
    { room_id: room.id, kind: "human", name: "AGENT:x", role: "dev" },
    { room_id: room.id, kind: "human", name: "x".repeat(101), role: "dev" },
    // неизвестные роль и вид — invalid, а не сырая ошибка CHECK
    { room_id: room.id, kind: "human", name: "ivan", role: "boss" as never },
    { room_id: room.id, kind: "robot" as never, name: "ivan", role: "dev" },
  ];
  for (const bad of badMembers) assert.throws(() => addMember(db, bad), (e: unknown) => code(e) === "invalid", JSON.stringify(bad));
  assert.equal(listMembers(db, room.id).length, 3);
  // база сама не пускает агента без agent_id и человека без имени
  assert.throws(() => db.prepare("INSERT INTO room_members (room_id, kind, agent_id, name, role) VALUES (?, 'agent', NULL, '', 'dev')").run(room.id), /CHECK constraint failed/);
  assert.throws(() => db.prepare("INSERT INTO room_members (room_id, kind, agent_id, name, role) VALUES (?, 'human', NULL, '', 'dev')").run(room.id), /CHECK constraint failed/);
  assert.equal(removeMember(db, room.id, a2.id), true);
  assert.equal(removeMember(db, room.id, a2.id), false);
  assert.equal(listMembers(db, room.id).length, 2);
});

test("номера тем сквозные в комнате для всех видов, у другой комнаты свой счёт; начальный статус вида", (t) => {
  const { db, pid, pid2 } = setup(t);
  const r1 = ensureProjectRoom(db, pid, "1", T0);
  const r2 = ensureProjectRoom(db, pid2, "2", T0);
  const bug = createTopic(db, { room_id: r1.id, kind: "case", title: "Не работает вход", author: "owner", time: T0 });
  const disc = createTopic(db, { room_id: r1.id, kind: "discussion", title: "Онбординг", author: "owner", time: T1 });
  const q = createTopic(db, { room_id: r1.id, kind: "question", title: "Почему медленно?", author: "owner", time: T1 });
  const d = createTopic(db, { room_id: r1.id, kind: "decision", title: "Postgres?", author: "owner", time: T1 });
  const other = createTopic(db, { room_id: r2.id, kind: "discussion", title: "x", author: "owner", time: T1 });
  assert.deepEqual([bug.num, disc.num, q.num, d.num], [1, 2, 3, 4]);
  assert.equal(other.num, 1);
  assert.deepEqual([bug.status, disc.status, q.status, d.status], ["signal", "open", "open", "open"]);
  assert.equal(bug.attempts, 0);
  assert.equal(bug.closed, null);
  // фильтры
  assert.deepEqual(listTopics(db, r1.id).map((x) => x.num), [4, 3, 2, 1]);
  assert.deepEqual(listTopics(db, r1.id, { kind: "case" }).map((x) => x.id), [bug.id]);
  assert.deepEqual(listTopics(db, r1.id, { status: ["open"] }).map((x) => x.num), [4, 3, 2]);
  assert.deepEqual(listTopics(db, r1.id, { kind: "question", status: ["signal"] }), []);
  assert.deepEqual(listTopics(db, r1.id, { status: [] }).length, 4);
  // правка полей
  const u = updateTopic(db, disc.id, { owner: "agent:3", brief: "до 15.12", conclusion: "**Решили:** три шага" }, T2)!;
  assert.equal(u.owner, "agent:3");
  assert.equal(u.conclusion, "**Решили:** три шага");
  assert.equal(u.updated, T2);
  assert.equal(u.status, "open");
});

test("moveTopic: статус и системное сообщение в ту же тему; запрещённый переход ничего не меняет", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const bug = createTopic(db, { room_id: room.id, kind: "case", title: "bug", author: "owner", time: T0 });
  const other = createTopic(db, { room_id: room.id, kind: "case", title: "другой", author: "owner", time: T0 });
  const agent = insertAgent(db, { name: "tester", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "tester" });
  const moved = moveTopic(db, bug.id, "triage", ` agent:${agent.id} `, T1);
  assert.equal(moved.status, "triage");
  assert.equal(moved.updated, T1);
  const msgs = listMessages(db, room.id, { topic_id: bug.id });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.kind, "system");
  assert.equal(msgs[0]!.author, "system");
  assert.equal(msgs[0]!.author_role, `agent:${agent.id}`);
  assert.equal(msgs[0]!.text, "статус: signal → triage");
  assert.deepEqual(listMessages(db, room.id, { topic_id: other.id }), []);
  assert.deepEqual(listMessages(db, room.id, { topic_id: null }), []);

  const before = count(db, "room_messages");
  let err: unknown;
  try {
    moveTopic(db, bug.id, "retest", "owner", T2);
  } catch (e) {
    err = e;
  }
  assert.equal(code(err), "bad_move");
  assert.equal(getTopic(db, bug.id)!.status, "triage");
  assert.equal(getTopic(db, bug.id)!.updated, T1);
  assert.equal(count(db, "room_messages"), before);
  // статус чужого вида
  assert.throws(() => moveTopic(db, bug.id, "ideas", "owner", T2), (e: unknown) => code(e) === "bad_move");
  assert.throws(() => moveTopic(db, 9999, "triage", "owner", T2), (e: unknown) => code(e) === "not_found");
});

test("moveTopic откатывает смену статуса, если системное сообщение не записалось", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  db.exec(`CREATE TRIGGER fail_msg BEFORE INSERT ON room_messages BEGIN SELECT RAISE(ABORT, 'нет записи'); END;`);
  assert.throws(() => moveTopic(db, d.id, "ideas", "owner", T1), /нет записи/);
  assert.equal(getTopic(db, d.id)!.status, "open");
  assert.equal(db.isTransaction, false);
});

test("обращение: две неудачные перепроверки → эскалация, attempts растёт; closed ставит время", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const b = createTopic(db, { room_id: room.id, kind: "case", title: "bug", author: "owner", time: T0 });
  for (const s of ["triage", "fixing", "retest", "fixing", "retest"] as const) moveTopic(db, b.id, s, "owner", T1);
  assert.equal(getTopic(db, b.id)!.attempts, 1);
  assert.throws(() => moveTopic(db, b.id, "fixing", "owner", T1), (e: unknown) => code(e) === "bad_move");
  const esc = moveTopic(db, b.id, "escalated", "owner", T1, "две неудачные проверки");
  assert.equal(esc.attempts, 2);
  assert.equal(esc.status, "escalated");
  assert.equal(listMessages(db, room.id, { topic_id: b.id }).at(-1)!.text, "статус: retest → escalated (две неудачные проверки)");
  moveTopic(db, b.id, "fixing", "owner", T1);
  moveTopic(db, b.id, "retest", "owner", T1);
  const closed = moveTopic(db, b.id, "closed", "owner", T2);
  assert.equal(closed.closed, T2);
  assert.equal(closed.attempts, 2);
});

test("обсуждение: «Доработать» возвращает в ideas; accepted закрывает тему", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  for (const s of ["ideas", "converge", "conclusion", "ideas", "converge", "conclusion"] as const) moveTopic(db, d.id, s, "owner", T1);
  assert.equal(getTopic(db, d.id)!.closed, null);
  assert.equal(getTopic(db, d.id)!.attempts, 0);
  assert.equal(moveTopic(db, d.id, "accepted", "owner", T2).closed, T2);
  assert.throws(() => moveTopic(db, d.id, "dropped", "owner", T2), (e: unknown) => code(e) === "bad_move");
});

test("открыть заново: только закрытое обращение; новая тема с reopened_from и связью reopen", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const b = createTopic(db, { room_id: room.id, kind: "case", title: "вход", author: "owner", severity: "high", env: "prod", time: T0 });
  assert.throws(() => reopenCase(db, b.id, "owner", T1), (e: unknown) => code(e) === "bad_move");
  moveTopic(db, b.id, "triage", "owner", T1);
  moveTopic(db, b.id, "closed", "owner", T1, "not_a_bug");
  const fresh = reopenCase(db, b.id, "owner", T2);
  assert.equal(fresh.status, "signal");
  assert.equal(fresh.reopened_from, b.id);
  assert.equal(fresh.num, 2);
  assert.equal(fresh.severity, "high");
  assert.deepEqual(listTopicLinks(db, b.id), [{ from_topic: fresh.id, to_topic: b.id, kind: "reopen" }]);
  assert.equal(getTopic(db, b.id)!.status, "closed");
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  assert.throws(() => reopenCase(db, d.id, "owner", T2), (e: unknown) => code(e) === "bad_move");
  assert.throws(() => reopenCase(db, 9999, "owner", T2), (e: unknown) => code(e) === "not_found");
});

test("сообщения: общий чат и тема раздельно, курсор before и limit, вложения JSON", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const topic = createTopic(db, { room_id: room.id, kind: "question", title: "q", author: "owner", time: T0 });
  const agent = insertAgent(db, { name: "analyst", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst" });
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) ids.push(addMessage(db, "owner", { room_id: room.id, text: `общ ${i}`, time: T1 }).id);
  const m = addMessage(db, `agent:${agent.id}`, {
    room_id: room.id,
    topic_id: topic.id,
    author_role: "analyst",
    text: "уточните",
    kind: "question",
    reply_to: ids[0],
    attachments: [{ name: "shot.png" }],
    time: T1,
  });
  assert.equal(m.source, "site");
  assert.deepEqual(m.attachments, [{ name: "shot.png" }]);
  assert.equal(m.reply_to, ids[0]);
  assert.deepEqual(listMessages(db, room.id, { topic_id: null }).map((x) => x.id), ids);
  assert.deepEqual(listMessages(db, room.id, { topic_id: topic.id }).map((x) => x.id), [m.id]);
  // последние 2 до курсора, по порядку от старых
  assert.deepEqual(listMessages(db, room.id, { topic_id: null, before: ids[4], limit: 2 }).map((x) => x.text), ["общ 2", "общ 3"]);
  assert.deepEqual(listMessages(db, room.id, { topic_id: null, before: ids[0] }), []);
  // испорченные вложения читаются пустым списком
  db.prepare("UPDATE room_messages SET attachments = 'не json' WHERE id = ?").run(m.id);
  assert.deepEqual(listMessages(db, room.id, { topic_id: topic.id })[0]!.attachments, []);
});

test("предложения: номер в теме, статусы merged/rejected требуют ссылки и причины", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d1 = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const d2 = createTopic(db, { room_id: room.id, kind: "discussion", title: "b", author: "owner", time: T0 });
  const p1 = addProposal(db, { topic_id: d1.id, author: "owner", title: "Три шага", pros: "коротко", time: T1 });
  const p2 = addProposal(db, { topic_id: d1.id, author: " owner ", title: "Тур", time: T1 });
  assert.equal(p2.author, "owner");
  const q1 = addProposal(db, { topic_id: d2.id, author: "owner", title: "x", time: T1 });
  assert.deepEqual([p1.num, p2.num, q1.num], [1, 2, 1]);
  assert.equal(p1.status, "open");
  assert.throws(() => setProposalStatus(db, p2.id, "merged"), (e: unknown) => code(e) === "invalid");
  assert.throws(() => setProposalStatus(db, p2.id, "rejected", { reason: "  " }), (e: unknown) => code(e) === "invalid");
  assert.equal(setProposalStatus(db, p2.id, "merged", { merged_into: p1.id })!.merged_into, p1.id);
  const chosen = setProposalStatus(db, p1.id, "chosen")!;
  assert.equal(chosen.status, "chosen");
  assert.equal(chosen.merged_into, null);
  assert.deepEqual(listProposals(db, d1.id).map((p) => p.status), ["chosen", "merged"]);
});

test("голос: повтор того же участника заменяет прежний; −1 без причины отклоняется и не пишется", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const p = addProposal(db, { topic_id: d.id, author: "owner", title: "x", time: T1 });
  const agent = insertAgent(db, { name: "dev", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "dev" });
  const ak = `agent:${agent.id}`;
  vote(db, "owner", { proposal_id: p.id, value: 1, reason: null });
  vote(db, ak, { proposal_id: p.id, value: 1, reason: null });
  vote(db, "owner", { proposal_id: p.id, value: -1, reason: " дорого " });
  assert.deepEqual(listVotes(db, p.id), [
    { proposal_id: p.id, voter: ak, value: 1, reason: null, voter_kind: "agent" },
    { proposal_id: p.id, voter: "owner", value: -1, reason: "дорого", voter_kind: "human" },
  ]);
  assert.throws(() => vote(db, ak, { proposal_id: p.id, value: -1, reason: "" }), (e: unknown) => code(e) === "invalid");
  assert.equal(listVotes(db, p.id).find((v) => v.voter === ak)!.value, 1);
  // база сама не пропускает −1 без причины
  assert.throws(
    () => db.prepare("INSERT INTO proposal_votes (proposal_id, voter, value, reason, voter_kind) VALUES (?, 'x', -1, NULL, 'human')").run(p.id),
    /CHECK constraint failed/,
  );
});

test("удаление проекта каскадно удаляет комнату, темы, сообщения, предложения и голоса", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  moveTopic(db, d.id, "ideas", "owner", T1);
  const p = addProposal(db, { topic_id: d.id, author: "owner", title: "x", time: T1 });
  vote(db, "owner", { proposal_id: p.id, value: 1, reason: null });
  addMember(db, { room_id: room.id, kind: "human", name: "ivan", role: "tester" });
  const d2 = createTopic(db, { room_id: room.id, kind: "case", title: "b", author: "owner", time: T0 });
  linkTopics(db, d2.id, d.id, "spawned");
  db.prepare("DELETE FROM projects WHERE id = ?").run(pid);
  for (const table of ["rooms", "room_members", "topics", "topic_links", "room_messages", "proposals", "proposal_votes"]) {
    assert.equal(count(db, table), 0, table);
  }
});

function insertRawRun(db: DatabaseSync, projectId: number): number {
  const r = db.prepare("INSERT INTO runs (project_id, agent, role, engine, started) VALUES (?, 'a', 'worker', 'claude', ?)").run(projectId, T0);
  return Number(r.lastInsertRowid);
}

test("getRoom и getTopicByNum: находят по id и номеру, несуществующее — undefined", (t) => {
  const { db, pid, pid2 } = setup(t);
  const r1 = ensureProjectRoom(db, pid, "1", T0);
  const r2 = ensureProjectRoom(db, pid2, "2", T0);
  assert.deepEqual(getRoom(db, r1.id), r1);
  assert.equal(getRoom(db, 9999), undefined);
  const a = createTopic(db, { room_id: r1.id, kind: "case", title: "a", author: "owner", time: T0 });
  const b = createTopic(db, { room_id: r2.id, kind: "case", title: "b", author: "owner", time: T0 });
  assert.equal(getTopicByNum(db, r1.id, 1)!.id, a.id);
  assert.equal(getTopicByNum(db, r2.id, 1)!.id, b.id);
  assert.equal(getTopicByNum(db, r1.id, 2), undefined);
});

test("участник-агент: несуществующий — not_found, в архиве — invalid; комната должна существовать", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const agent = insertAgent(db, { name: "old", role: "worker", engine: "claude", allowed_commands: [] });
  assert.throws(() => addMember(db, { room_id: room.id, kind: "agent", agent_id: 9999, role: "dev" }), (e: unknown) => code(e) === "not_found");
  db.prepare("UPDATE agents SET archived_at = ? WHERE id = ?").run(T0, agent.id);
  assert.throws(() => addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "dev" }), (e: unknown) => code(e) === "invalid");
  assert.throws(() => addMember(db, { room_id: 9999, kind: "human", name: "owner", role: "owner" }), (e: unknown) => code(e) === "not_found");
  assert.equal(count(db, "room_members"), 0);
});

test("updateTopic: только поля из белого списка, null очищает, пустой патч не меняет updated", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", owner: "agent:1", time: T0 });
  updateTopic(db, d.id, { conclusion: "итог" }, T1);
  const cleared = updateTopic(db, d.id, { owner: null, conclusion: null }, T1)!;
  assert.equal(cleared.owner, null);
  assert.equal(cleared.conclusion, null);
  assert.equal(updateTopic(db, d.id, {}, T2)!.updated, T1);
  for (const bad of [{ status: "accepted" }, { room_id: 5 }, { "title = 'x', status": "accepted" }]) {
    assert.throws(() => updateTopic(db, d.id, bad as never, T2), (e: unknown) => code(e) === "invalid");
  }
  const after = getTopic(db, d.id)!;
  assert.equal(after.status, "open");
  assert.equal(after.room_id, room.id);
  assert.equal(after.updated, T1);
});

test("moveTopic: причина из пробелов не даёт скобок в системном сообщении", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  moveTopic(db, d.id, "ideas", "owner", T1, "   ");
  assert.equal(listMessages(db, room.id, { topic_id: d.id })[0]!.text, "статус: open → ideas");
});

test("открыть заново дважды нельзя: повтор — conflict, новая тема не создаётся; переоткрывают последнюю", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const b = createTopic(db, { room_id: room.id, kind: "case", title: "вход", author: "owner", time: T0 });
  moveTopic(db, b.id, "triage", "owner", T1);
  moveTopic(db, b.id, "closed", "owner", T1, "duplicate");
  const fresh = reopenCase(db, b.id, "owner", T2);
  const before = count(db, "topics");
  assert.throws(() => reopenCase(db, b.id, "owner", T2), (e: unknown) => code(e) === "conflict");
  // и после закрытия переоткрытой исходную снова открыть нельзя
  moveTopic(db, fresh.id, "triage", "owner", T2);
  moveTopic(db, fresh.id, "closed", "owner", T2, "not_a_bug");
  assert.throws(() => reopenCase(db, b.id, "owner", T2), (e: unknown) => code(e) === "conflict");
  assert.equal(count(db, "topics"), before);
  assert.equal(reopenCase(db, fresh.id, "owner", T2).reopened_from, fresh.id);
});

test("createTopic: reopened_from из другой комнаты — invalid; несуществующая комната — not_found", (t) => {
  const { db, pid, pid2 } = setup(t);
  const r1 = ensureProjectRoom(db, pid, "1", T0);
  const r2 = ensureProjectRoom(db, pid2, "2", T0);
  const foreign = createTopic(db, { room_id: r2.id, kind: "case", title: "x", author: "owner", time: T0 });
  assert.throws(
    () => createTopic(db, { room_id: r1.id, kind: "case", title: "y", author: "owner", reopened_from: foreign.id, time: T1 }),
    (e: unknown) => code(e) === "invalid",
  );
  assert.throws(() => createTopic(db, { room_id: 9999, kind: "case", title: "y", author: "owner", time: T1 }), (e: unknown) => code(e) === "not_found");
  assert.throws(() => createTopic(db, { room_id: r1.id, kind: "bug" as never, title: "y", author: "owner", time: T1 }), (e: unknown) => code(e) === "invalid");
  assert.equal(count(db, "topics"), 1);
});

test("addMessage: пустой автор, чужие тема, ответ и прогон отклоняются и ничего не пишут", (t) => {
  const { db, pid, pid2 } = setup(t);
  const r1 = ensureProjectRoom(db, pid, "1", T0);
  const r2 = ensureProjectRoom(db, pid2, "2", T0);
  const foreignTopic = createTopic(db, { room_id: r2.id, kind: "question", title: "x", author: "owner", time: T0 });
  const foreignMsg = addMessage(db, "owner", { room_id: r2.id, text: "там", time: T0 });
  const ownRun = insertRawRun(db, pid);
  const foreignRun = insertRawRun(db, pid2);
  const before = count(db, "room_messages");
  const bad: [{ actor?: string } & Partial<Parameters<typeof addMessage>[2]>, string][] = [
    [{ actor: "   " }, "invalid"],
    [{ actor: "" }, "invalid"],
    [{ topic_id: foreignTopic.id }, "invalid"],
    [{ topic_id: 9999 }, "invalid"],
    [{ reply_to: foreignMsg.id }, "invalid"],
    [{ run_id: foreignRun }, "invalid"],
    [{ run_id: 9999 }, "invalid"],
    [{ room_id: 9999 }, "not_found"],
    [{ kind: "shout" as never }, "invalid"],
    [{ source: "fax" as never }, "invalid"],
  ];
  for (const [{ actor, ...patch }, want] of bad) {
    assert.throws(() => addMessage(db, actor ?? "owner", { room_id: r1.id, text: "т", time: T1, ...patch }), (e: unknown) => code(e) === want, JSON.stringify(patch));
  }
  assert.equal(count(db, "room_messages"), before);
  assert.equal(db.isTransaction, false);
  const agent = insertAgent(db, { name: "dev", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: r1.id, kind: "agent", agent_id: agent.id, role: "dev" });
  const ok = addMessage(db, ` agent:${agent.id} `, { room_id: r1.id, text: "т", run_id: ownRun, time: T1 });
  assert.equal(ok.author, `agent:${agent.id}`);
  assert.equal(ok.run_id, ownRun);
});

test("addMessage: повтор внешнего сообщения (room, source, external_id) отклоняется базой", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  addMessage(db, "owner", { room_id: room.id, text: "a", source: "telegram", external_id: "42", time: T0 });
  assert.throws(
    () => addMessage(db, "owner", { room_id: room.id, text: "a", source: "telegram", external_id: "42", time: T0 }),
    /UNIQUE constraint failed/,
  );
  // без external_id повторы разрешены
  addMessage(db, "owner", { room_id: room.id, text: "b", time: T0 });
  addMessage(db, "owner", { room_id: room.id, text: "b", time: T0 });
  assert.equal(count(db, "room_messages"), 3);
});

test("listMessages: limit по умолчанию 50, не больше 500 и не меньше 1; вложения — только массив", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const ins = db.prepare("INSERT INTO room_messages (room_id, author, text, created) VALUES (?, 'owner', ?, ?)");
  for (let i = 0; i < 520; i++) ins.run(room.id, `m${i}`, T0);
  assert.equal(listMessages(db, room.id, { topic_id: null }).length, 50);
  assert.equal(listMessages(db, room.id, { topic_id: null, limit: 10_000 }).length, 500);
  const one = listMessages(db, room.id, { topic_id: null, limit: 0 });
  assert.equal(one.length, 1);
  assert.equal(one[0]!.text, "m519");
  db.prepare("UPDATE room_messages SET attachments = '{\"a\":1}' WHERE text = 'm519'").run();
  assert.deepEqual(listMessages(db, room.id, { topic_id: null, limit: 1 })[0]!.attachments, []);
});

test("setProposalStatus: rejected пишет причину; merged только в другое предложение той же темы", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d1 = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const d2 = createTopic(db, { room_id: room.id, kind: "discussion", title: "b", author: "owner", time: T0 });
  const p1 = addProposal(db, { topic_id: d1.id, author: "owner", title: "1", time: T1 });
  const p2 = addProposal(db, { topic_id: d1.id, author: "owner", title: "2", time: T1 });
  const q1 = addProposal(db, { topic_id: d2.id, author: "owner", title: "x", time: T1 });
  const rej = setProposalStatus(db, p2.id, "rejected", { reason: " дорого " })!;
  assert.equal(rej.status, "rejected");
  assert.equal(rej.reason, "дорого");
  for (const target of [p1.id, q1.id, 9999]) {
    assert.throws(() => setProposalStatus(db, p1.id, "merged", { merged_into: target }), (e: unknown) => code(e) === "invalid", String(target));
  }
  assert.equal(getProposal(db, p1.id)!.status, "open");
  assert.equal(setProposalStatus(db, 9999, "chosen"), undefined);
});

test("голос: несуществующее предложение — not_found; база не пускает −1 с пустой или пробельной причиной", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const p = addProposal(db, { topic_id: d.id, author: "owner", title: "x", time: T1 });
  assert.throws(() => vote(db, "owner", { proposal_id: 9999, value: 1, reason: null }), (e: unknown) => code(e) === "not_found");
  for (const reason of ["", "   "]) {
    assert.throws(
      () => db.prepare("INSERT INTO proposal_votes (proposal_id, voter, value, reason, voter_kind) VALUES (?, 'x', -1, ?, 'human')").run(p.id, reason),
      /CHECK constraint failed/,
    );
  }
  assert.equal(count(db, "proposal_votes"), 0);
});

test("связи тем: только между разными темами одной комнаты; чужая связь в базе не видна", (t) => {
  const { db, pid, pid2 } = setup(t);
  const r1 = ensureProjectRoom(db, pid, "1", T0);
  const r2 = ensureProjectRoom(db, pid2, "2", T0);
  const a = createTopic(db, { room_id: r1.id, kind: "case", title: "a", author: "owner", time: T0 });
  const b = createTopic(db, { room_id: r1.id, kind: "case", title: "b", author: "owner", time: T0 });
  const foreign = createTopic(db, { room_id: r2.id, kind: "case", title: "x", author: "owner", time: T0 });
  linkTopics(db, b.id, a.id, "duplicate");
  linkTopics(db, b.id, a.id, "duplicate");
  assert.deepEqual(listTopicLinks(db, a.id), [{ from_topic: b.id, to_topic: a.id, kind: "duplicate" }]);
  const pairs: [number, number][] = [
    [a.id, foreign.id],
    [foreign.id, a.id],
    [a.id, 9999],
    [a.id, a.id],
  ];
  for (const [from, to] of pairs) {
    assert.throws(() => linkTopics(db, from, to, "spawned"), (e: unknown) => code(e) === "invalid", `${from} → ${to}`);
  }
  assert.equal(count(db, "topic_links"), 1);
  // связь в обход слоя (старые данные) между комнатами не отдаётся ни с одной стороны
  db.prepare("INSERT INTO topic_links (from_topic, to_topic, kind) VALUES (?, ?, 'spawned')").run(a.id, foreign.id);
  assert.deepEqual(listTopicLinks(db, a.id), [{ from_topic: b.id, to_topic: a.id, kind: "duplicate" }]);
  assert.deepEqual(listTopicLinks(db, foreign.id), []);
});

test("голос: только участник комнаты предложения; voter_kind из записи участника, не из входа", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "1", T0);
  const other = ensureProjectRoom(db, pid2, "2", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const p = addProposal(db, { topic_id: d.id, author: "owner", title: "x", time: T1 });
  const inRoom = insertAgent(db, { name: "in", role: "worker", engine: "claude", allowed_commands: [] });
  const outside = insertAgent(db, { name: "out", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: inRoom.id, role: "analyst" });
  addMember(db, { room_id: other.id, kind: "agent", agent_id: outside.id, role: "analyst" });
  addMember(db, { room_id: room.id, kind: "human", name: "ivan", role: "tester" });
  addMember(db, { room_id: other.id, kind: "human", name: "petr", role: "tester" });
  // не участники: агент другой комнаты, человек другой комнаты, system, несуществующий агент
  for (const voter of [`agent:${outside.id}`, "petr", "system", "agent:9999"]) {
    assert.throws(() => vote(db, voter, { proposal_id: p.id, value: 1, reason: null }), (e: unknown) => code(e) === "forbidden", voter);
  }
  assert.equal(count(db, "proposal_votes"), 0);
  // подмена: тело запроса передано целиком с чужими voter и voter_kind — голос пишется от actor с видом из записи участника
  const body = (voter: string, voter_kind: string) => ({ proposal_id: p.id, voter, value: 1 as const, reason: null, voter_kind }) as never;
  assert.equal(vote(db, `agent:${inRoom.id}`, body("owner", "human")).voter_kind, "agent");
  assert.equal(vote(db, "ivan", body(`agent:${inRoom.id}`, "agent")).voter_kind, "human");
  assert.equal(vote(db, "owner", body("ivan", "agent")).voter_kind, "human");
  assert.deepEqual(
    listVotes(db, p.id).map((v) => [v.voter, v.voter_kind]),
    [
      [`agent:${inRoom.id}`, "agent"],
      ["ivan", "human"],
      ["owner", "human"],
    ],
  );
  // повтор с другим voter_kind во входе вид не меняет
  vote(db, "ivan", { proposal_id: p.id, value: -1, reason: "долго", voter_kind: "agent" } as never);
  assert.deepEqual(
    listVotes(db, p.id).find((v) => v.voter === "ivan"),
    { proposal_id: p.id, voter: "ivan", value: -1, reason: "долго", voter_kind: "human" },
  );
  // участник, удалённый из комнаты, больше не голосует
  const m = listMembers(db, room.id).find((x) => x.name === "ivan")!;
  removeMember(db, room.id, m.id);
  assert.throws(() => vote(db, "ivan", { proposal_id: p.id, value: 1, reason: null }), (e: unknown) => code(e) === "forbidden");
});

test("setProposalStatus: объединение не даёт цикла по цепочке merged_into", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const a = addProposal(db, { topic_id: d.id, author: "owner", title: "A", time: T1 });
  const b = addProposal(db, { topic_id: d.id, author: "owner", title: "B", time: T1 });
  const c = addProposal(db, { topic_id: d.id, author: "owner", title: "C", time: T1 });
  setProposalStatus(db, b.id, "merged", { merged_into: a.id });
  // прямой цикл: B → A, затем A → B
  assert.throws(() => setProposalStatus(db, a.id, "merged", { merged_into: b.id }), (e: unknown) => code(e) === "invalid");
  // длинный цикл: C → B → A, затем A → C
  setProposalStatus(db, c.id, "merged", { merged_into: b.id });
  assert.throws(() => setProposalStatus(db, a.id, "merged", { merged_into: c.id }), (e: unknown) => code(e) === "invalid");
  assert.equal(getProposal(db, a.id)!.status, "open");
  assert.equal(getProposal(db, a.id)!.merged_into, null);
  // без цикла объединение в конец цепочки проходит
  const e = addProposal(db, { topic_id: d.id, author: "owner", title: "E", time: T1 });
  assert.equal(setProposalStatus(db, e.id, "merged", { merged_into: c.id })!.merged_into, c.id);
});

test("вложения: схема и предел числа проверяются до записи; чужая форма в базе читается пустым списком", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const ok = addMessage(db, "owner", { room_id: room.id, text: "a", attachments: [{ name: "log.txt", mime: "text/plain", size: 12 }], time: T1 });
  assert.deepEqual(ok.attachments, [{ name: "log.txt", mime: "text/plain", size: 12 }]);
  const many = Array.from({ length: MAX_ATTACHMENTS }, (_, i) => ({ name: `f${i}` }));
  assert.equal(addMessage(db, "owner", { room_id: room.id, text: "b", attachments: many, time: T1 }).attachments.length, MAX_ATTACHMENTS);
  const bad: unknown[] = [
    [...many, { name: "лишний" }],
    [{ name: "" }],
    [{ name: "x", html: "<script>" }],
    [{ name: "x".repeat(201) }],
    [{ name: "x", url: "u".repeat(2001) }],
    [{ name: "x", size: -1 }],
    ["строка"],
  ];
  for (const attachments of bad) {
    assert.throws(
      () => addMessage(db, "owner", { room_id: room.id, text: "c", attachments: attachments as never, time: T1 }),
      (e: unknown) => code(e) === "invalid",
      JSON.stringify(attachments).slice(0, 60),
    );
  }
  assert.equal(count(db, "room_messages"), 2);
  db.prepare(`UPDATE room_messages SET attachments = '[{"name":"x","html":"<b>"}]' WHERE id = ?`).run(ok.id);
  assert.deepEqual(listMessages(db, room.id, { topic_id: null })[0]!.attachments, []);
});

test("setMemberDuty несуществующего участника — undefined; reopened_from на несуществующую тему — invalid", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  assert.equal(setMemberDuty(db, room.id, 9999, true), undefined);
  assert.throws(
    () => createTopic(db, { room_id: room.id, kind: "case", title: "y", author: "owner", reopened_from: 9999, time: T1 }),
    (e: unknown) => code(e) === "invalid",
  );
  assert.equal(count(db, "topics"), 0);
});

test("addMessage: автор только участник комнаты; от имени system и с видом system пишет только сервис", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "1", T0);
  const other = ensureProjectRoom(db, pid2, "2", T0);
  const topic = createTopic(db, { room_id: room.id, kind: "case", title: "x", author: "owner", time: T0 });
  const inRoom = insertAgent(db, { name: "in", role: "worker", engine: "claude", allowed_commands: [] });
  const outside = insertAgent(db, { name: "out", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: inRoom.id, role: "tester" });
  addMember(db, { room_id: other.id, kind: "agent", agent_id: outside.id, role: "tester" });
  addMember(db, { room_id: other.id, kind: "human", name: "petr", role: "tester" });
  const bad: [{ actor?: string } & Partial<Parameters<typeof addMessage>[2]>, string][] = [
    [{ actor: "system" }, "forbidden"],
    [{ actor: " system " }, "forbidden"],
    [{ actor: `agent:${outside.id}` }, "forbidden"],
    [{ actor: "agent:9999" }, "forbidden"],
    [{ actor: "petr" }, "forbidden"],
    [{ actor: "x".repeat(101) }, "invalid"],
    [{ kind: "system" }, "invalid"],
    [{ actor: "system", kind: "system" }, "invalid"],
  ];
  for (const [{ actor, ...patch }, want] of bad) {
    assert.throws(
      () => addMessage(db, actor ?? "owner", { room_id: room.id, topic_id: topic.id, text: "т", time: T1, ...patch }),
      (e: unknown) => code(e) === want,
      JSON.stringify({ actor, ...patch }).slice(0, 60),
    );
  }
  assert.equal(count(db, "room_messages"), 0);
  assert.equal(addMessage(db, `agent:${inRoom.id}`, { room_id: room.id, text: "т", time: T1 }).author, `agent:${inRoom.id}`);
  // поле author в теле запроса игнорируется: автор — actor
  const spoof = addMessage(db, `agent:${inRoom.id}`, { room_id: room.id, author: "owner", text: "т", time: T1 } as never);
  assert.equal(spoof.author, `agent:${inRoom.id}`);
  // системное сообщение пишет сервис при смене статуса
  moveTopic(db, topic.id, "triage", "owner", T1);
  assert.deepEqual(
    listMessages(db, room.id, { topic_id: topic.id }).map((m) => [m.author, m.kind]),
    [["system", "system"]],
  );
});

test("author_role: только роль автора в этой комнате; без неё — первая его роль", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "1", T0);
  const other = ensureProjectRoom(db, pid2, "2", T0);
  const agent = insertAgent(db, { name: "a", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "tester" });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "dev" });
  addMember(db, { room_id: other.id, kind: "agent", agent_id: agent.id, role: "lead" });
  addMember(db, { room_id: room.id, kind: "human", name: "ivan", role: "analyst" });
  const me = `agent:${agent.id}`;
  const msg = (actor: string, author_role?: string | null) => addMessage(db, actor, { room_id: room.id, text: "т", author_role, time: T1 });
  assert.equal(msg(me).author_role, "tester");
  assert.equal(msg(me, null).author_role, "tester");
  assert.equal(msg(me, "dev").author_role, "dev");
  assert.equal(msg("ivan").author_role, "analyst");
  assert.equal(msg("owner").author_role, "owner");
  const before = count(db, "room_messages");
  const bad: [string, string, string][] = [
    [me, "owner", "forbidden"], // чужая роль
    [me, "lead", "forbidden"], // роль из другой комнаты
    ["ivan", "moderator", "forbidden"],
    ["owner", "lead", "forbidden"],
    [me, "boss", "invalid"], // не роль
    [me, "x".repeat(101), "invalid"],
  ];
  for (const [actor, role, want] of bad) {
    assert.throws(() => msg(actor, role), (e: unknown) => code(e) === want, `${actor} ${role.slice(0, 20)}`);
  }
  assert.equal(count(db, "room_messages"), before);
  // owner в room_members с дополнительной ролью может подписаться и ею
  addMember(db, { room_id: room.id, kind: "human", name: "owner", role: "lead" });
  assert.equal(msg("owner", "lead").author_role, "lead");
  assert.equal(msg("owner").author_role, "owner");
});

test("зарезервированные ключи в любом регистре не дают участника, даже если строка попала в базу в обход слоя", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const ins = db.prepare("INSERT INTO room_members (room_id, kind, agent_id, name, role) VALUES (?, 'human', NULL, ?, 'dev')");
  for (const name of ["system", "SYSTEM", "System", "Agent:7", "AGENT:x"]) {
    ins.run(room.id, name);
    assert.throws(() => addMessage(db, name, { room_id: room.id, text: "т", time: T1 }), (e: unknown) => code(e) === "forbidden", name);
  }
  // обычное имя в той же записи работает — значит отказ именно из-за зарезервированного ключа
  ins.run(room.id, "Systema");
  assert.equal(addMessage(db, "Systema", { room_id: room.id, text: "т", time: T1 }).author, "Systema");
});

test("moveTopic: actor не участник комнаты темы — forbidden, статус и лента не меняются", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "1", T0);
  const other = ensureProjectRoom(db, pid2, "2", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  const outside = insertAgent(db, { name: "out", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: other.id, kind: "agent", agent_id: outside.id, role: "lead" });
  addMember(db, { room_id: other.id, kind: "human", name: "petr", role: "lead" });
  for (const actor of ["system", "SYSTEM", `agent:${outside.id}`, "agent:9999", "petr", "кто угодно"]) {
    assert.throws(() => moveTopic(db, d.id, "ideas", actor, T1), (e: unknown) => code(e) === "forbidden", actor);
  }
  assert.throws(() => moveTopic(db, d.id, "ideas", "  ", T1), (e: unknown) => code(e) === "invalid");
  assert.equal(getTopic(db, d.id)!.status, "open");
  assert.equal(getTopic(db, d.id)!.updated, T0);
  assert.equal(count(db, "room_messages"), 0);
});

test("setMemberDuty и removeMember: участник другой комнаты не меняется и не удаляется", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "1", T0);
  const other = ensureProjectRoom(db, pid2, "2", T0);
  const foreign = addMember(db, { room_id: other.id, kind: "human", name: "petr", role: "tester" });
  assert.equal(setMemberDuty(db, room.id, foreign.id, true), undefined);
  assert.equal(listMembers(db, other.id)[0]!.on_duty, false);
  assert.equal(removeMember(db, room.id, foreign.id), false);
  assert.equal(listMembers(db, other.id).length, 1);
  // в своей комнате — работает
  assert.equal(setMemberDuty(db, other.id, foreign.id, true)!.on_duty, true);
  assert.equal(removeMember(db, other.id, foreign.id), true);
});

test("время записей проверяется до записи: неверное — invalid, лента читается", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const p = addProposal(db, { topic_id: d.id, author: "owner", title: "x", time: T1 });
  addMessage(db, "owner", { room_id: room.id, topic_id: d.id, text: "ok", time: T1 });
  const tables = ["topics", "room_messages", "proposals"];
  const before = tables.map((x) => count(db, x));
  const isInvalid = (e: unknown) => code(e) === "invalid";
  for (const time of ["2026-12-01", "2026-12-01T10:00:00Z", "", "вчера", "2026-12-01 10:00"]) {
    assert.throws(() => addMessage(db, "owner", { room_id: room.id, topic_id: d.id, text: "т", time }), isInvalid, `addMessage ${time}`);
    assert.throws(() => createTopic(db, { room_id: room.id, kind: "case", title: "y", author: "owner", time }), isInvalid, `createTopic ${time}`);
    assert.throws(() => updateTopic(db, d.id, { brief: "b" }, time), isInvalid, `updateTopic ${time}`);
    assert.throws(() => moveTopic(db, d.id, "ideas", "owner", time), isInvalid, `moveTopic ${time}`);
    assert.throws(() => addProposal(db, { topic_id: d.id, author: "owner", title: "y", time }), isInvalid, `addProposal ${time}`);
    assert.throws(() => ensureProjectRoom(db, pid, "Чат", time), isInvalid, `ensureProjectRoom ${time}`);
  }
  assert.deepEqual(tables.map((x) => count(db, x)), before);
  const topic = getTopic(db, d.id)!;
  assert.equal(topic.status, "open");
  assert.equal(topic.brief, "");
  assert.equal(topic.updated, T0);
  assert.equal(getProposal(db, p.id)!.created, T1);
  assert.deepEqual(listMessages(db, room.id, { topic_id: d.id }).map((m) => m.text), ["ok"]);
});

test("ensureProjectRoom: несуществующий проект — not_found, комната не создаётся", (t) => {
  const { db } = setup(t);
  assert.throws(() => ensureProjectRoom(db, 9999, "x", T0), (e: unknown) => code(e) === "not_found");
  assert.equal(count(db, "rooms"), 0);
});

test("addMessage: текст до MAX_MESSAGE_TEXT символов, длиннее — invalid", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  assert.equal(addMessage(db, "owner", { room_id: room.id, text: "я".repeat(MAX_MESSAGE_TEXT), time: T1 }).text.length, MAX_MESSAGE_TEXT);
  assert.throws(
    () => addMessage(db, "owner", { room_id: room.id, text: "я".repeat(MAX_MESSAGE_TEXT + 1), time: T1 }),
    (e: unknown) => code(e) === "invalid",
  );
  assert.equal(count(db, "room_messages"), 1);
});

test("addProposal, createTopic и reopenCase: нет темы — not_found, автор не участник — forbidden", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const b = createTopic(db, { room_id: room.id, kind: "case", title: "b", author: "owner", time: T0 });
  moveTopic(db, b.id, "triage", "owner", T0);
  moveTopic(db, b.id, "closed", "owner", T0, "duplicate");
  assert.throws(() => addProposal(db, { topic_id: 9999, author: "owner", title: "x", time: T1 }), (e: unknown) => code(e) === "not_found");
  for (const author of ["system", "agent:1", "ivan", ""]) {
    const want = author === "" ? "invalid" : "forbidden";
    assert.throws(() => addProposal(db, { topic_id: d.id, author, title: "x", time: T1 }), (e: unknown) => code(e) === want, author);
    assert.throws(() => createTopic(db, { room_id: room.id, kind: "case", title: "x", author, time: T1 }), (e: unknown) => code(e) === want, author);
    assert.throws(() => reopenCase(db, b.id, author, T1), (e: unknown) => code(e) === want, author);
  }
  assert.equal(count(db, "proposals"), 0);
  assert.equal(count(db, "topics"), 2);
  assert.equal(count(db, "topic_links"), 0);
});

test("updateTopic: null или не строка для title/brief — invalid; несуществующая тема — undefined", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "x", author: "owner", time: T0 });
  for (const bad of [{ title: null }, { brief: null }, { title: 5 }]) {
    assert.throws(() => updateTopic(db, d.id, bad as never, T1), (e: unknown) => code(e) === "invalid", JSON.stringify(bad));
  }
  assert.equal(getTopic(db, d.id)!.title, "x");
  assert.equal(getTopic(db, d.id)!.updated, T0);
  assert.equal(updateTopic(db, 9999, { title: "y" }, T1), undefined);
});

function insertPlan(db: DatabaseSync, projectId: number): number {
  return Number(
    db
      .prepare("INSERT INTO plans (project_id, goal, status, engine, max_turns, created, updated) VALUES (?, 'g', 'ready', 'claude', 5, ?, ?)")
      .run(projectId, T0, T0).lastInsertRowid,
  );
}
function insertOrchestra(db: DatabaseSync, projectId: number): number {
  return Number(db.prepare("INSERT INTO orchestras (project_id, goal, created, updated) VALUES (?, 'g', ?, ?)").run(projectId, T0, T0).lastInsertRowid);
}
function insertDecision(db: DatabaseSync, projectId: number, num: number): void {
  db.prepare("INSERT INTO decisions (project_id, num, title, created) VALUES (?, ?, 'adr', ?)").run(projectId, num, T0);
}

test("updateTopic: числовые ссылки — только целые > 0 или null; строка, дробь, 0 — invalid, лента читается", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "decision", title: "x", author: "owner", time: T0 });
  const plan = insertPlan(db, pid);
  for (const col of ["decision_num", "plan_id", "orchestra_id"] as const) {
    for (const v of [String(plan), "abc", 1.5, 0, -1, true]) {
      assert.throws(() => updateTopic(db, d.id, { [col]: v } as never, T1), (e: unknown) => code(e) === "invalid", `${col}=${JSON.stringify(v)}`);
    }
  }
  const after = getTopic(db, d.id)!;
  assert.equal(after.plan_id, null);
  assert.equal(after.decision_num, null);
  assert.equal(after.orchestra_id, null);
  assert.equal(after.updated, T0);
  assert.equal(listTopics(db, room.id).length, 1);
});

test("updateTopic: план, оркестр и решение — только из проекта комнаты; null снимает ссылку", (t) => {
  const { db, pid, pid2 } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "decision", title: "x", author: "owner", time: T0 });
  const ownPlan = insertPlan(db, pid);
  const foreignPlan = insertPlan(db, pid2);
  const ownOrch = insertOrchestra(db, pid);
  const foreignOrch = insertOrchestra(db, pid2);
  insertDecision(db, pid, 3);
  insertDecision(db, pid2, 7);
  const bad: Record<string, number>[] = [
    { plan_id: foreignPlan },
    { plan_id: 9999 },
    { orchestra_id: foreignOrch },
    { orchestra_id: 9999 },
    { decision_num: 7 },
    { decision_num: 99 },
    // хорошее поле вместе с плохим — не пишется ничего
    { plan_id: ownPlan, orchestra_id: foreignOrch },
  ];
  for (const patch of bad) {
    assert.throws(() => updateTopic(db, d.id, patch, T1), (e: unknown) => code(e) === "invalid", JSON.stringify(patch));
  }
  const untouched = getTopic(db, d.id)!;
  assert.equal(untouched.plan_id, null);
  assert.equal(untouched.orchestra_id, null);
  assert.equal(untouched.decision_num, null);
  assert.equal(untouched.updated, T0);

  const ok = updateTopic(db, d.id, { plan_id: ownPlan, orchestra_id: ownOrch, decision_num: 3 }, T1)!;
  assert.equal(ok.plan_id, ownPlan);
  assert.equal(ok.orchestra_id, ownOrch);
  assert.equal(ok.decision_num, 3);
  assert.equal(ok.updated, T1);
  const cleared = updateTopic(db, d.id, { plan_id: null, orchestra_id: null, decision_num: null }, T2)!;
  assert.equal(cleared.plan_id, null);
  assert.equal(cleared.orchestra_id, null);
  assert.equal(cleared.decision_num, null);
});

test("тексты темы и предложения ограничены по длине; createTopic пишет owner, brief, title без пробелов по краям", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const long = "x".repeat(MAX_TOPIC_TITLE + 1);
  const huge = "y".repeat(MAX_MESSAGE_TEXT + 1);
  const base = { room_id: room.id, kind: "discussion" as const, author: "owner", time: T0 };
  for (const extra of [{ title: long }, { title: "   " }, { title: "a", brief: huge }, { title: "a", owner: long }, { title: "a", env: long }]) {
    assert.throws(() => createTopic(db, { ...base, ...extra }), (e: unknown) => code(e) === "invalid", Object.keys(extra).join());
  }
  assert.equal(count(db, "topics"), 0);
  const d = createTopic(db, { ...base, title: "  тема  ", owner: "agent:3", brief: "рамки" });
  assert.equal(d.title, "тема");
  assert.equal(d.owner, "agent:3");
  assert.equal(d.brief, "рамки");
  assert.equal(createTopic(db, { ...base, title: "x".repeat(MAX_TOPIC_TITLE) }).title.length, MAX_TOPIC_TITLE);

  assert.throws(() => updateTopic(db, d.id, { title: long }, T1), (e: unknown) => code(e) === "invalid");
  assert.throws(() => updateTopic(db, d.id, { conclusion: huge }, T1), (e: unknown) => code(e) === "invalid");
  assert.equal(updateTopic(db, d.id, { conclusion: "y".repeat(MAX_MESSAGE_TEXT) }, T1)!.conclusion!.length, MAX_MESSAGE_TEXT);

  const pbase = { topic_id: d.id, author: "owner", time: T1 };
  for (const extra of [{ title: long }, { title: " " }, { title: "a", body: huge }, { title: "a", pros: huge }, { title: "a", cons: huge }]) {
    assert.throws(() => addProposal(db, { ...pbase, ...extra }), (e: unknown) => code(e) === "invalid", Object.keys(extra).join());
  }
  assert.equal(count(db, "proposals"), 0);
  const p = addProposal(db, { ...pbase, title: "П", body: "y".repeat(MAX_MESSAGE_TEXT) });
  assert.throws(() => setProposalStatus(db, p.id, "rejected", { reason: huge }), (e: unknown) => code(e) === "invalid");
  assert.equal(getProposal(db, p.id)!.status, "open");
  assert.throws(() => vote(db, "owner", { proposal_id: p.id, value: -1, reason: huge }), (e: unknown) => code(e) === "invalid");
  assert.equal(count(db, "proposal_votes"), 0);
});

test("вложения: ссылка только http(s) или путь от корня сайта", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const good = ["https://example.com/a.png", "http://127.0.0.1:4310/x?y=1", "/files/1/shot.png", "HTTPS://EXAMPLE.COM"];
  for (const url of good) {
    assert.equal(addMessage(db, "owner", { room_id: room.id, text: "a", attachments: [{ name: "f", url }], time: T1 }).attachments[0]!.url, url);
  }
  const bad = [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<b>",
    "file:///etc/passwd",
    "vbscript:x",
    "//evil.example/x",
    "/\\evil.example",
    "https://",
    "https:// x",
    "relative/path",
    " https://a.b",
  ];
  for (const url of bad) {
    assert.throws(
      () => addMessage(db, "owner", { room_id: room.id, text: "b", attachments: [{ name: "f", url }], time: T1 }),
      (e: unknown) => code(e) === "invalid",
      url,
    );
  }
  assert.equal(count(db, "room_messages"), good.length);
});

test("setProposalStatus: уже испорченная цепочка merged_into с циклом не зацикливает проверку", (t) => {
  const { db, pid } = setup(t);
  const room = ensureProjectRoom(db, pid, "Чат", T0);
  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "a", author: "owner", time: T0 });
  const a = addProposal(db, { topic_id: d.id, author: "owner", title: "A", time: T1 });
  const b = addProposal(db, { topic_id: d.id, author: "owner", title: "B", time: T1 });
  const c = addProposal(db, { topic_id: d.id, author: "owner", title: "C", time: T1 });
  // B ↔ C в обход слоя (старые данные): обход останавливается на уже посещённом
  db.prepare("UPDATE proposals SET status = 'merged', merged_into = ? WHERE id = ?").run(c.id, b.id);
  db.prepare("UPDATE proposals SET status = 'merged', merged_into = ? WHERE id = ?").run(b.id, c.id);
  assert.equal(setProposalStatus(db, a.id, "merged", { merged_into: b.id })!.merged_into, b.id);
});
