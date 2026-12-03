import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, CreateProjectSchema, RoomTopicSchema, ServerEventSchema, TopicDetailSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerRooms } from "../src/api/rooms.ts";
import { registerRoomsDiscussion } from "../src/api/rooms-discussion.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { getDecision } from "../src/db/decisions.ts";
import { openDb } from "../src/db/index.ts";
import { getOrchestra } from "../src/db/orchestra.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom, getTopicByNum, listMessages, listProposals, moveTopic, updateTopic, vote } from "../src/db/rooms.ts";
import { formatConclusion } from "../src/rooms/discussion-actions.ts";

// Обсуждение через API (SPR-43-SERVER-DISCUSSION_FLOW): «Принять», «Доработать», «Отложить» и раздельный счёт голосов.

const T = "2026-12-01 10:00:00";

async function setup(opts: { planner?: boolean } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T);
  const agent = insertAgent(db, { name: "an", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agent.id, role: "analyst", on_duty: true });
  const quick: string[] = [];
  const started: number[] = [];
  const app = Fastify();
  registerErrorHandler(app);
  registerRooms(app, { db, bus });
  registerRoomsDiscussion(app, {
    db,
    bus,
    ...(opts.planner === false
      ? {}
      : {
          startQuickTask: async (projectId: number, data: { text: string }) => {
            quick.push(data.text);
            return insertPlan(db, { project_id: projectId, goal: data.text, engine: "claude", max_turns: 10, created: T });
          },
        }),
    startOrchestra: (id) => started.push(id),
  });
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const base = `/api/projects/${pid}/room`;
  /** Обсуждение в статусе status (через переходы владельца); в выводе — текст по шаблону. */
  const discussion = async (status: "ideas" | "conclusion" = "conclusion") => {
    const r = await req("POST", `${base}/topics`, { kind: "discussion", title: "Онбординг", brief: "Как встречать новичков" });
    assert.equal(r.status, 201);
    const t = TopicDetailSchema.parse(r.body).topic;
    moveTopic(db, t.id, "ideas", "owner", T);
    if (status === "conclusion") {
      moveTopic(db, t.id, "converge", "owner", T);
      updateTopic(db, t.id, { conclusion: formatConclusion({ decided: "Три шага", rejected: "Видео-тур: дорого", open: "", next: "Сделать три шага" }) }, T);
      moveTopic(db, t.id, "conclusion", "owner", T);
    }
    return t;
  };
  const after = async () => {
    await app.close();
    db.close();
  };
  return { db, app, events, pid, room, agent, req, base, discussion, quick, started, after };
}

const err = (body: unknown) => ApiErrorSchema.parse(body);

test("GET темы: счёт голосов людей и агентов раздельно", async (t) => {
  const s = await setup();
  t.after(s.after);
  const tp = await s.discussion("ideas");
  const r = await s.req("POST", `${s.base}/topics/${tp.num}/proposals`, { title: "Три шага" });
  assert.equal(r.status, 201);
  const p = listProposals(s.db, tp.id)[0]!;
  assert.equal((await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: 1 })).status, 200);
  vote(s.db, `agent:${s.agent.id}`, { proposal_id: p.id, value: -1, reason: "долго" });

  const det = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${tp.num}`)).body);
  const view = det.proposals[0]!;
  assert.deepEqual(view.score, { for: 1, against: 0 });
  assert.deepEqual(view.agent_score, { for: 0, against: 1 });
  assert.deepEqual(view.votes.map((v) => [v.voter, v.voter_kind, v.value]).sort(), [
    [`agent:${s.agent.id}`, "agent", -1],
    ["owner", "human", 1],
  ]);
});

test("«Принять» с задачами: решение проекта, быстрая задача техлиду, тема accepted; повтор — 409", async (t) => {
  const s = await setup();
  t.after(s.after);
  const tp = await s.discussion();
  const r = await s.req("POST", `${s.base}/topics/${tp.num}/accept`, { next: "tasks" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const topic = RoomTopicSchema.parse(r.body);
  assert.equal(topic.status, "accepted");
  assert.ok(topic.decision_num !== null && topic.plan_id !== null);
  assert.equal(topic.orchestra_id, null);
  const d = getDecision(s.db, s.pid, topic.decision_num!)!;
  assert.deepEqual([d.title, d.status, d.source_kind, d.source_ref, d.decision, d.author], ["Онбординг", "accepted", "idea", "T-1", "Три шага", "owner"]);
  assert.equal(s.quick.length, 1);
  assert.match(s.quick[0]!, /Дальше: Сделать три шага/);
  assert.ok(s.events.some((e) => e.type === "room.topic" && e.topic.status === "accepted"));
  assert.ok(s.events.some((e) => e.type === "room.message" && /статус: conclusion → accepted \(решение №1, задачи через техлида\)/.test(e.message.text)));

  const again = await s.req("POST", `${s.base}/topics/${tp.num}/accept`, { next: "none" });
  assert.equal(again.status, 409);
  assert.match(err(again.body).message, /только из «conclusion»/);
});

test("«Принять» в оркестр и без шагов; без планировщика задачи — 409, тема остаётся в выводе", async (t) => {
  const s = await setup({ planner: false });
  t.after(s.after);
  const a = await s.discussion();
  const no = await s.req("POST", `${s.base}/topics/${a.num}/accept`, { next: "tasks" });
  assert.equal(no.status, 409);
  assert.match(err(no.body).message, /планирование не настроено/);
  assert.equal(getTopicByNum(s.db, s.room.id, a.num)?.status, "conclusion");

  const o = RoomTopicSchema.parse((await s.req("POST", `${s.base}/topics/${a.num}/accept`, { next: "orchestra" })).body);
  assert.equal(o.status, "accepted");
  const orch = getOrchestra(s.db, o.orchestra_id!)!;
  assert.equal(orch.project_id, s.pid);
  assert.match(orch.goal, /^T-1 «Онбординг»: Три шага/);
  assert.deepEqual(s.started, [orch.id]);
  assert.ok(s.events.some((e) => e.type === "orchestra.changed" && e.orchestra.id === orch.id));

  const b = await s.discussion();
  const n = RoomTopicSchema.parse((await s.req("POST", `${s.base}/topics/${b.num}/accept`, {})).body);
  assert.equal(n.status, "accepted");
  assert.equal(n.decision_num, 2);
  assert.equal(n.plan_id, null);
  assert.equal(n.orchestra_id, null);
});

test("«Доработать» и «Отложить»: статусы, комментарий владельца, проверки тела и вида темы", async (t) => {
  const s = await setup();
  t.after(s.after);
  const tp = await s.discussion();
  assert.equal((await s.req("POST", `${s.base}/topics/${tp.num}/rework`, { comment: "  " })).status, 400);
  const r = await s.req("POST", `${s.base}/topics/${tp.num}/rework`, { comment: "Добавьте вариант для мобильных" });
  assert.equal(r.status, 200);
  assert.equal(RoomTopicSchema.parse(r.body).status, "ideas");
  const msgs = listMessages(s.db, s.room.id, { topic_id: tp.id });
  assert.equal(msgs.at(-1)?.author, "owner");
  assert.equal(msgs.at(-1)?.text, "Добавьте вариант для мобильных");
  assert.ok(s.events.some((e) => e.type === "room.message" && e.message.text === "Добавьте вариант для мобильных"));
  // из «идей» доработать нельзя
  assert.equal((await s.req("POST", `${s.base}/topics/${tp.num}/rework`, { comment: "ещё" })).status, 409);

  assert.equal((await s.req("POST", `${s.base}/topics/${tp.num}/drop`, {})).status, 400);
  const d = await s.req("POST", `${s.base}/topics/${tp.num}/drop`, { reason: "не время" });
  assert.equal(RoomTopicSchema.parse(d.body).status, "dropped");
  assert.equal((await s.req("POST", `${s.base}/topics/${tp.num}/drop`, { reason: "снова" })).status, 409);

  const c = await s.req("POST", `${s.base}/topics`, { kind: "case", title: "Баг" });
  const cnum = TopicDetailSchema.parse(c.body).topic.num;
  const notDisc = await s.req("POST", `${s.base}/topics/${cnum}/accept`, {});
  assert.equal(notDisc.status, 409);
  assert.match(err(notDisc.body).message, /не обсуждение/);
  assert.equal((await s.req("POST", `${s.base}/topics/99/drop`, { reason: "x" })).status, 404);
});
