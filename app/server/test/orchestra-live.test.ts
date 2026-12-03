import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, OrchestraDetailSchema, OrchestraSchema } from "@sheberhana/shared";
import type { EngineEvent, OrchestraRole, OrchestraStatus, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertRun, insertUsage } from "../src/db/runs.ts";
import {
  getOrchestra,
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  latestOrchestraBuild,
  listOrchestraMessages,
  updateOrchestra,
} from "../src/db/orchestra.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { CONTINUE_TEXT, ENTER_TEXT, createOrchestraRunner } from "../src/orchestra/rounds.ts";
import { orchestraStage } from "../src/orchestra/stage.ts";
import { TEAM_APPROVED_TEXT } from "../src/orchestra/team.ts";

const TOKEN = "t";
const T0 = "2026-11-27 10:00:00";
const ROLES: [string, "need" | "build"][] = [
  ["editor", "need"],
  ["backend", "build"],
];

function setup(opts: { roles?: boolean; approved?: boolean; autopilot?: boolean } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, { project_id: project.id, goal: "Сайт", autopilot: opts.autopilot ?? false, created: T0 });
  const roles: OrchestraRole[] = [];
  if (opts.roles !== false) {
    for (const [key, phase] of ROLES) {
      const agent = insertAgent(db, { name: `${key}-sonnet`, role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [] });
      roles.push(insertOrchestraRole(db, { build_id: build.id, key, title: `Роль ${key}`, rights: "worker", phase, instruction: `Инструкция ${key}`, agent_id: agent.id }));
    }
  }
  const say = (text: string) =>
    insertOrchestraMessage(db, { build_id: build.id, author: "orchestrator", kind: "system", text, created: T0 });
  if (opts.approved) say(`${TEAM_APPROVED_TEXT} владельцем`);
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const req = async (method: "GET" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  return { db, bus, events, app, req, project, orchestra, build, roles, say };
}

const setStatus = (s: ReturnType<typeof setup>, status: OrchestraStatus) =>
  updateOrchestra(s.db, s.orchestra.id, { status, updated: T0 });

test("orchestraStage: все этапы по статусу и сообщениям", async () => {
  const s = setup();
  const stage = () => {
    const o = getOrchestra(s.db, s.orchestra.id)!;
    return orchestraStage(s.db, o, s.build, listOrchestraMessages(s.db, s.build.id));
  };
  assert.equal(stage(), "team", "команда не одобрена");
  s.say(`${TEAM_APPROVED_TEXT} владельцем`);
  assert.equal(stage(), "need");
  s.say(`${ENTER_TEXT} Роль backend`);
  assert.equal(stage(), "build");
  s.say(CONTINUE_TEXT);
  assert.equal(stage(), "need", "после «продолжить» часть начинается заново");
  s.say(`${ENTER_TEXT} Роль backend`);
  for (const st of ["paused", "failed", "stopped"] as const) {
    setStatus(s, st);
    assert.equal(stage(), "build", `статус ${st} — этап по сообщениям`);
  }
  setStatus(s, "summary");
  assert.equal(stage(), "summary");
  setStatus(s, "approved");
  assert.equal(stage(), "summary");
  setStatus(s, "swarm");
  assert.equal(stage(), "swarm");
  setStatus(s, "done");
  assert.equal(stage(), "report");
  await s.app.close();
});

test("GET деталь: stage и расход по ролям и всего", async () => {
  const s = setup({ approved: true });
  const cost = (c: number) => {
    const run = insertRun(s.db, { project_id: s.project.id, task_id: null, agent: "x", role: "worker", engine: "claude", started: T0 });
    insertUsage(s.db, { run_id: run.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: c, model: "m" });
    return run.id;
  };
  const msg = (author: string, run_id: number) =>
    insertOrchestraMessage(s.db, { build_id: s.build.id, author, kind: "message", text: "привет", run_id, created: T0 });
  msg("editor", cost(0.25));
  msg("editor", cost(0.5));
  msg("backend", cost(1));
  insertOrchestraMessage(s.db, { build_id: s.build.id, author: "orchestrator", kind: "system", text: "Слово", run_id: cost(2), created: T0 });

  const r = await s.req("GET", `/api/orchestras/${s.orchestra.id}`);
  assert.equal(r.status, 200);
  const d = OrchestraDetailSchema.parse(r.body);
  assert.equal(d.stage, "need");
  assert.deepEqual(d.spent, { editor: 0.75, backend: 1 });
  assert.equal(d.spent_total, 3.75);
  assert.deepEqual(d.writing, []);
  await s.app.close();
});

test("PATCH: потолки и переключатели, событие orchestra.changed", async () => {
  const s = setup({ approved: true });
  const r = await s.req("PATCH", `/api/orchestras/${s.orchestra.id}`, { max_rounds: 5, max_cost: 2.5, autopilot_swarm: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = OrchestraSchema.parse(r.body);
  assert.equal(o.max_rounds, 5);
  assert.equal(o.max_cost, 2.5);
  assert.equal(o.autopilot_swarm, true);
  assert.equal(o.autopilot, false);
  assert.ok(s.events.some((e) => e.type === "orchestra.changed" && e.orchestra.max_rounds === 5));
  const r2 = await s.req("PATCH", `/api/orchestras/${s.orchestra.id}`, { autopilot: true });
  assert.equal(OrchestraSchema.parse(r2.body).autopilot, true);
  assert.equal(getOrchestra(s.db, s.orchestra.id)!.max_rounds, 5, "остальное не тронуто");
  await s.app.close();
});

test("PATCH: автопилот одобряет команду, которая ждёт одобрения", async () => {
  const s = setup();
  const r = await s.req("PATCH", `/api/orchestras/${s.orchestra.id}`, { autopilot: true });
  assert.equal(r.status, 200);
  const texts = listOrchestraMessages(s.db, s.build.id).map((m) => m.text);
  assert.ok(texts.some((t) => t.startsWith(TEAM_APPROVED_TEXT) && t.includes("автопилот")));
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${s.orchestra.id}`)).body);
  assert.equal(d.stage, "need");
  await s.app.close();
});

test("PATCH: автопилот без ролей команду не одобряет, уже одобренную — не трогает", async () => {
  const empty = setup({ roles: false });
  assert.equal((await empty.req("PATCH", `/api/orchestras/${empty.orchestra.id}`, { autopilot: true })).status, 200);
  assert.equal(listOrchestraMessages(empty.db, empty.build.id).some((m) => m.text.startsWith(TEAM_APPROVED_TEXT)), false);
  await empty.app.close();

  const ok = setup({ approved: true });
  assert.equal((await ok.req("PATCH", `/api/orchestras/${ok.orchestra.id}`, { autopilot: true })).status, 200);
  assert.equal(listOrchestraMessages(ok.db, ok.build.id).filter((m) => m.text.startsWith(TEAM_APPROVED_TEXT)).length, 1);
  await ok.app.close();
});

test("PATCH: пустое тело и неверные значения — 400, нет оркестра — 404, stopped и done — 409", async () => {
  const s = setup({ approved: true });
  const url = `/api/orchestras/${s.orchestra.id}`;
  assert.equal((await s.req("PATCH", url, {})).status, 400);
  assert.equal((await s.req("PATCH", url, { max_cost: -1 })).status, 400);
  assert.equal((await s.req("PATCH", url, { max_rounds: 0 })).status, 400);
  assert.equal((await s.req("PATCH", url, { nope: 1 })).status, 400);
  assert.equal((await s.req("PATCH", "/api/orchestras/999", { max_rounds: 5 })).status, 404);
  for (const st of ["stopped", "done"] as const) {
    setStatus(s, st);
    assert.equal((await s.req("PATCH", url, { max_rounds: 5 })).status, 409, st);
  }
  assert.notEqual(getOrchestra(s.db, s.orchestra.id)!.max_rounds, 5);
  await s.app.close();
});

test("PATCH: автопилот роя без готового итога ничего не запускает", async () => {
  const s = setup({ approved: true });
  setStatus(s, "summary");
  const r = await s.req("PATCH", `/api/orchestras/${s.orchestra.id}`, { autopilot_swarm: true });
  assert.equal(r.status, 200);
  assert.equal(getOrchestra(s.db, s.orchestra.id)!.status, "summary");
  await s.app.close();
});

test("раунды: writing и orchestra.typing — ключ роли во время хода, пусто после", async (t) => {
  const s = setup({ approved: true });
  const id = s.orchestra.id;
  const seen: { call: string; writing: string[] }[] = [];
  let runner!: ReturnType<typeof createOrchestraRunner>;
  let need = 0;
  const engine: EngineAdapter = {
    name: "fake",
    async *run(job) {
      const next = /next-(\d+)\.json/.exec(job.prompt);
      const reply = /reply-(\d+)-([a-z0-9-]+)\.json/.exec(job.prompt);
      assert.ok(next || reply, "непонятное задание");
      seen.push({ call: reply ? `reply:${reply[2]}` : "next", writing: runner.writing(id) });
      let file: string, text: string;
      if (reply) {
        file = reply[0];
        text = JSON.stringify({ text: "Ответ" });
      } else {
        file = next![0];
        const building = job.prompt.includes("Часть чата: «как сделать»");
        need += 1;
        text = JSON.stringify(
          need === 1 ? { speakers: [{ role: "editor", about: "о" }] } : building || need > 2 ? { phase_done: { summary: "ok" } } : { phase_done: { summary: "нужно" } },
        );
      }
      await new Promise((r) => setTimeout(r, 5));
      if (job.outDir) fs.writeFileSync(path.join(job.outDir, file), text);
      const usage: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "m" };
      yield usage;
      yield { type: "end", exit_code: 0 };
    },
  };
  const plansDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-live-"));
  runner = createOrchestraRunner({ db: s.db, bus: s.bus, engines: { claude: engine }, plansDir });
  t.after(async () => {
    await runner.stopAll();
    await s.app.close();
    fs.rmSync(plansDir, { recursive: true, force: true });
  });

  assert.deepEqual(runner.writing(id), []);
  runner.kick(id);
  await runner.idle();

  assert.equal(getOrchestra(s.db, id)!.status, "summary");
  assert.deepEqual(seen.find((x) => x.call === "next")!.writing, ["orchestrator"]);
  assert.deepEqual(seen.find((x) => x.call === "reply:editor")!.writing, ["editor"]);
  assert.deepEqual(runner.writing(id), []);

  const typing = s.events.flatMap((e) => (e.type === "orchestra.typing" ? [e.writing] : []));
  assert.ok(typing.some((w) => w.length === 1 && w[0] === "editor"));
  assert.ok(typing.some((w) => w.length === 1 && w[0] === "orchestrator"));
  assert.deepEqual(typing[typing.length - 1], [], "после хода — без ролей");
  for (const e of s.events) {
    if (e.type === "orchestra.typing") {
      assert.equal(e.orchestra_id, id);
      assert.equal(e.build, latestOrchestraBuild(s.db, id)!.number);
      assert.equal(e.project_id, s.project.id);
    }
  }
});
