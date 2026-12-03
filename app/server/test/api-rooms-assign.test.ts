import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, createTopic, ensureProjectRoom, getTopic, moveTopic } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { saveSplit } from "../src/rooms/assign.ts";

// API раскладки и дежурств (SPR-46-SERVER-LEAD_ASSIGN): распределяет только лид комнаты или владелец.

const TOKEN = "t";
const NOW = "2026-12-02 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
    else if (typeof a === "string" && a.startsWith("agent:")) setAuditMeta(req, { actor: a as `agent:${string}` });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-02 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const human = (name: string, role: "lead" | "tester" | "dev") => {
    const u = createUser(db, { name, time: NOW });
    ensureProjectMember(db, { project_id: pid, user_id: u.id, role: "member", time: NOW, added_by: 1 });
    const m = addMember(db, { room_id: room.id, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(u.id, m.id);
    return { user: u.id, member: m.id };
  };
  const lead = human("Лида", "lead");
  const tester = human("Тима", "tester");
  const bob = human("Боб", "dev");
  const topic = createTopic(db, { room_id: room.id, kind: "case", title: "Падает вход", author: "owner", brief: "", time: NOW });
  moveTopic(db, topic.id, "triage", "owner", NOW);
  moveTopic(db, topic.id, "fixing", "owner", NOW);
  moveTopic(db, topic.id, "escalated", "owner", NOW);
  const req = async (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, actor?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, unknown>) : undefined };
  };
  return { db, app, pid, room, topic, lead, tester, bob, req };
}

const items = [
  { title: "Починить куку сессии", kind: "ai", scope: ["app/server/src/api/login.ts"], area: "SERVER" },
  { title: "Проверить на телефоне", kind: "human", assignee: { name: "Боб" } },
];

test("API: распределить может лид комнаты; участник без роли лида и агент — 403", async () => {
  const s = setup();
  try {
    const split = saveSplit(s.db, { topic_id: s.topic.id, author: "agent:1", items: items.map((i) => ({ body: "", scope: [], assignee: {}, ...i })) as never, time: NOW });
    const url = `/api/projects/${s.pid}/room/topics/${s.topic.num}/split`;

    const view = await s.req("GET", url, undefined, `user:${s.tester.user}`);
    assert.equal(view.status, 200);
    assert.equal(view.body!.can_apply, false);
    assert.equal((view.body!.split as { id: number }).id, split.id);
    assert.equal((await s.req("GET", url, undefined, `user:${s.lead.user}`)).body!.can_apply, true);

    assert.equal((await s.req("POST", url, { items, split_id: split.id }, `user:${s.tester.user}`)).status, 403);
    assert.equal((await s.req("POST", url, { items, split_id: split.id }, `user:${s.bob.user}`)).status, 403);
    assert.equal((await s.req("POST", url, { items, split_id: split.id }, "agent:7")).status, 403);
    assert.equal(getTopic(s.db, s.topic.id)!.status, "escalated");
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n, 0);

    const ok = await s.req("POST", url, { items, split_id: split.id, publish: true }, `user:${s.lead.user}`);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const tasks = ok.body!.tasks as { kind: string; status: string; assignee_user_id: number | null }[];
    assert.deepEqual(
      tasks.map((x) => [x.kind, x.status, x.assignee_user_id]),
      [
        ["ai", "new", null],
        ["human", "new", s.bob.user],
      ],
    );
    assert.equal((ok.body!.topic as { status: string }).status, "fixing");
    // повторно — тема уже не в эскалации
    assert.equal((await s.req("POST", url, { items }, `user:${s.lead.user}`)).status, 409);
  } finally {
    await s.app.close();
  }
});

test("API: график дежурств правит лид или владелец; GET показывает, кого звать", async () => {
  const s = setup();
  try {
    const url = `/api/projects/${s.pid}/room/duty`;
    const shift = { role: "dev", member_id: s.bob.member, from: "2026-11-30 00:00:00", weekly: true };
    assert.equal((await s.req("POST", url, shift, `user:${s.tester.user}`)).status, 403);
    const add = await s.req("POST", url, shift, `user:${s.lead.user}`);
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.equal((await s.req("POST", url, { ...shift, role: "lead" })).status, 400); // Боб не лид

    const got = await s.req("GET", url);
    assert.equal(got.status, 200);
    assert.equal((got.body!.shifts as unknown[]).length, 1);
    const devChain = (got.body!.chain as Record<string, { kind: string; member_id?: number; why?: string }[]>).dev!;
    assert.deepEqual(devChain[0], { kind: "member", member_id: s.bob.member, why: "schedule" });
    assert.equal((got.body!.members as { id: number; on_duty: boolean }[]).find((m) => m.id === s.bob.member)!.on_duty, true);

    const id = (add.body as { id: number }).id;
    assert.equal((await s.req("DELETE", `${url}/${id}`, undefined, `user:${s.tester.user}`)).status, 403);
    assert.equal((await s.req("DELETE", `${url}/${id}`)).status, 200);
    assert.equal((await s.req("DELETE", `${url}/${id}`)).status, 404);
  } finally {
    await s.app.close();
  }
});
