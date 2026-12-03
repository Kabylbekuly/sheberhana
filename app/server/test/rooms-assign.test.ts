import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent, MemberRole } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, createTopic, ensureProjectRoom, getTopic, listMessages, moveTopic } from "../src/db/rooms.ts";
import { getTask } from "../src/db/tasks.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { roomAgentTurn } from "../src/rooms/agent.ts";
import { ASSIGN_AGENT_ACTIONS, SPLIT_MARK, applySplit, latestSplit, proposeSplitAction } from "../src/rooms/assign.ts";
import { caseActionsFor } from "../src/rooms/case-agent.ts";
import { REPLY_FILE } from "../src/rooms/prompt.ts";

// Раскладка по эскалации (SPR-46-SERVER-LEAD_ASSIGN): техлид-агент предлагает propose_split, лид распределяет.

type T = { after: (fn: () => void | Promise<void>) => void };
const T0 = "2026-12-02 10:00:00";

function usage(): EngineEvent {
  return { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "fake-1" };
}

function adapter(reply: string): EngineAdapter {
  return {
    name: "fake",
    async *run(job) {
      if (job.outDir) fs.writeFileSync(path.join(job.outDir, REPLY_FILE), reply);
      yield usage();
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup(t: T, reply: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-room-assign-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-02 10:00");
  const room = ensureProjectRoom(db, project.id, "demo", T0);
  const mkAgent = (name: string, role: MemberRole, engine = "fake") => {
    const a = insertAgent(db, { name, role: "lead", engine, allowed_commands: [] });
    addMember(db, { room_id: room.id, kind: "agent", agent_id: a.id, role, on_duty: true });
    return a;
  };
  const techlead = mkAgent("tl-opus", "techlead");
  const dev = mkAgent("dev-codex", "dev", "codex");
  const human = (name: string, role: MemberRole) => {
    const u = createUser(db, { name, time: T0 });
    ensureProjectMember(db, { project_id: project.id, user_id: u.id, role: "member", time: T0, added_by: 1 });
    const m = addMember(db, { room_id: room.id, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(u.id, m.id);
    return u;
  };
  const lead = human("Лида", "lead");
  const bob = human("Боб", "dev");
  const topic = createTopic(db, { room_id: room.id, kind: "case", title: "Падает вход", author: "owner", brief: "500 при входе", time: T0 });
  moveTopic(db, topic.id, "triage", "owner", T0);
  moveTopic(db, topic.id, "fixing", "owner", T0);
  moveTopic(db, topic.id, "escalated", "owner", T0);
  db.prepare("UPDATE topics SET attempts = 2 WHERE id = ?").run(topic.id);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const deps = {
    db,
    bus,
    dir: path.join(root, "turns"),
    engineFor: () => ({ adapter: adapter(reply), engine: "fake", model: "fake-1" }),
    cases: caseActionsFor({ db, board }),
    extraActions: ASSIGN_AGENT_ACTIONS,
  };
  return { db, board, project, room, topic, techlead, dev, lead, bob, deps };
}

const proposal = JSON.stringify({
  text: "Причина: сессия теряется после смены схемы куки.",
  kind: "message",
  actions: [
    {
      type: "propose_split",
      analysis: "кука сессии",
      items: [
        { title: "Починить выдачу куки сессии", body: "Вернуть SameSite", kind: "ai", scope: ["app/server/src/api/login.ts"], area: "SERVER", assignee: { role: "dev" } },
        { title: "Проверить вход на телефоне", kind: "ai", assignee: { role: "dev" } },
      ],
    },
  ],
});

test("эскалация → техлид предлагает раскладку → лид меняет исполнителя на человека → задачи созданы, тема fixing", async (t) => {
  const s = setup(t, proposal);
  const res = await roomAgentTurn(s.deps, { room_id: s.room.id, topic_id: s.topic.id, role: "techlead", agent_id: s.techlead.id, reason: "эскалация" });
  assert.equal(res.status, "answered", res.error);
  assert.deepEqual(res.rejected, []);

  const split = latestSplit(s.db, s.topic.id);
  assert.ok(split);
  assert.equal(split.status, "open");
  assert.equal(split.author, `agent:${s.techlead.id}`);
  assert.equal(split.items.length, 2);
  const msg = listMessages(s.db, s.room.id, { topic_id: s.topic.id }).find((m) => m.text.startsWith(SPLIT_MARK));
  assert.ok(msg, "сообщение с предложением");
  assert.match(msg.text, /\[ИИ\] Починить выдачу куки сессии · scope: app\/server\/src\/api\/login\.ts → агент dev-codex/);

  // лид отдаёт второй пункт человеку
  const items = split.items.map((it, i) => (i === 1 ? { ...it, kind: "human" as const, assignee: { name: "Боб" } } : it));
  const out = applySplit({ db: s.db, board: s.board }, s.topic.id, "Лида", { items, publish: true, split_id: split.id }, "2026-12-02 11:00:00");

  assert.equal(out.topic.status, "fixing");
  assert.equal(out.topic.attempts, 0);
  assert.equal(out.tasks.length, 2);
  const [ai, hum] = out.tasks.map((x) => getTask(s.db, s.project.id, x.id)!);
  assert.equal(ai!.kind ?? "ai", "ai");
  assert.equal(ai!.status, "new");
  assert.equal(ai!.engine, "codex");
  assert.deepEqual(ai!.scope, ["app/server/src/api/login.ts"]);
  assert.match(ai!.id, /-SERVER-BUG/);
  assert.equal(hum!.kind, "human");
  assert.equal(hum!.assignee_user_id, s.bob.id);
  assert.equal(hum!.status, "new");
  for (const x of [ai!, hum!]) {
    const row = s.db.prepare("SELECT topic_id FROM tasks WHERE project_id = ? AND id = ?").get(s.project.id, x.id) as { topic_id: number };
    assert.equal(row.topic_id, s.topic.id);
  }
  assert.equal(latestSplit(s.db, s.topic.id)!.status, "applied");
  const summary = listMessages(s.db, s.room.id, { topic_id: s.topic.id }).find((m) => m.kind === "system" && m.text.startsWith("распределено:"));
  assert.ok(summary);
  assert.match(summary.text, /@Боб/);
  assert.equal(getTopic(s.db, s.topic.id)!.status, "fixing");
});

test("ИИ-задачи без галочки — черновики; неизвестный человек — ничего не создано", (t) => {
  const s = setup(t, proposal);
  assert.throws(
    () =>
      applySplit({ db: s.db, board: s.board }, s.topic.id, "Лида", {
        items: [
          { title: "Раз", body: "", kind: "ai", scope: [], assignee: {} },
          { title: "Два", body: "", kind: "human", scope: [], assignee: { name: "Никто" } },
        ],
      }, T0),
    /кому назначить/,
  );
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n, 0);
  assert.equal(getTopic(s.db, s.topic.id)!.status, "escalated");

  const out = applySplit({ db: s.db, board: s.board }, s.topic.id, "owner", { items: [{ title: "Раз", body: "", kind: "ai", scope: [], assignee: {} }, { title: "Два", body: "", kind: "human", scope: [], assignee: { role: "lead" } }] }, T0);
  assert.equal(out.tasks[0]!.status, "draft");
  assert.equal(out.tasks[1]!.assignee_user_id, s.lead.id);
});

test("propose_split — только техлиду или лиду и только в эскалированном обращении", (t) => {
  const s = setup(t, proposal);
  assert.equal(proposeSplitAction.allowed("techlead", getTopic(s.db, s.topic.id)!), true);
  assert.equal(proposeSplitAction.allowed("analyst", getTopic(s.db, s.topic.id)!), false);
  moveTopic(s.db, s.topic.id, "fixing", "owner", T0);
  assert.equal(proposeSplitAction.allowed("techlead", getTopic(s.db, s.topic.id)!), false);
});
