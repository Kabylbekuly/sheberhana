import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, OrchestraDetailSchema, OrchestraSchema } from "@sheberhana/shared";
import type { EngineEvent, OrchestraDetail, Plan, ServerEvent as BusEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTasks } from "../src/db/tasks.ts";
import { listPages } from "../src/db/kb.ts";
import { getOrchestra, latestOrchestraBuild } from "../src/db/orchestra.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { createPage } from "../src/kb/pages.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { buildApp } from "../src/api/app.ts";
import { launchSwarm } from "../src/orchestra/handoff.ts";
import { CONTRACT_FILE, RESULT_DIR, SPEC_FILE, contractPageTitle, specPageTitle } from "../src/orchestra/result-prompt.ts";

// «Запустить рой» из готового итога: план утверждён, рой стартовал, ТЗ и контракт — страницами базы, оркестр swarm.

const TOKEN = "t".repeat(32);
const ROLES: [string, "need" | "build"][] = [
  ["editor", "need"],
  ["backend", "build"],
];
const MAIN = "SPR-1-ORCH-ADD_FEED";
const SUBS = ["SPR-1-ORCH-ADD_FEED_API", "SPR-1-ORCH-ADD_FEED_SCREEN"];
const GOAL = "Новостной портал";

function taskFile(id: string, parent?: string, scope?: string): string {
  return [
    "---",
    `id: ${id}`,
    `title: Задача ${id}`,
    ...(parent !== undefined ? [`parent: ${parent}`] : []),
    "priority: P1",
    `scope: ${scope ?? (parent !== undefined ? `src/${id}.ts` : "-")}`,
    "depends_on:",
    "check:",
    "complexity: normal",
    "---",
    "",
    `# ${id}`,
    "",
    "## Цель",
    `Текст задачи ${id}.`,
    "",
    "## Критерии готовности",
    "- [ ] работает",
    "",
  ].join("\n");
}

const USAGE: EngineEvent = {
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0.01,
  model: "fake-1",
};

interface Fake {
  /** Подзадачи с общим scope — план роя не утвердится. */
  overlap: boolean;
}

/** Поддельный движок: команда, модератор, роли и техлид итога (как в orchestra-result). */
function engine(fake: Fake): EngineAdapter {
  const seen = new Map<string, { need: number; build: number }>();
  return {
    name: "fake",
    async *run(job) {
      const dir = job.outDir;
      const write = (file: string, body: unknown) =>
        fs.writeFileSync(path.join(dir!, file), typeof body === "string" ? body : JSON.stringify(body));
      const next = /next-\d+\.json/.exec(job.prompt);
      const reply = /reply-\d+-([a-z0-9-]+)\.json/.exec(job.prompt);
      if (dir === undefined) {
        // исполнитель подзадачи роя: ничего не делает
      } else if (job.prompt.includes("собираешь команду")) {
        write("team.json", {
          roles: ROLES.map(([key, phase]) => ({
            key,
            title: `Роль ${key}`,
            rights: "worker",
            phase,
            instruction: `Инструкция ${key}`,
            from_role: null,
            model: { engine: "claude", id: "claude-sonnet-5-5" },
            knowledge: [],
            why: `зачем ${key}`,
          })),
        });
      } else if (next) {
        const phase = job.prompt.includes("Часть чата: «что нужно»") ? "need" : "build";
        const s = seen.get(dir) ?? { need: 0, build: 0 };
        seen.set(dir, s);
        s[phase] += 1;
        const role = phase === "need" ? "editor" : "backend";
        write(next[0], s[phase] === 1 ? { speakers: [{ role, about: "по делу" }] } : { phase_done: { summary: `Итог ${phase}` } });
      } else if (reply) {
        write(reply[0], reply[1] === "editor" ? { text: "Нужна лента", decisions: ["Лента — главная"] } : { text: "Сделаю API" });
      } else if (job.prompt.includes("Команда ролей (оркестр")) {
        fs.mkdirSync(path.join(dir, RESULT_DIR), { recursive: true });
        write(path.join(RESULT_DIR, SPEC_FILE), "# ТЗ\nлента\n");
        write(path.join(RESULT_DIR, CONTRACT_FILE), "# Контракт\nGET /feed\n");
        write(`${MAIN}.md`, taskFile(MAIN));
        for (const id of SUBS) write(`${id}.md`, taskFile(id, MAIN, fake.overlap ? "src/feed.ts" : undefined));
        write("SUMMARY.md", "title: Лента\nготово\n");
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-handoff-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: BusEvent[] = [];
  bus.on((e) => void events.push(e));
  const fake: Fake = { overlap: false };
  const app = buildApp({
    db,
    bus,
    token: TOKEN,
    version: "test",
    engines: { claude: engine(fake) },
    plansDir: path.join(root, "plans"),
    pollMs: 3_600_000,
    afterClose: () => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-27 10:00").id;
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const detail = async (id: number) => OrchestraDetailSchema.parse((await req("GET", `/api/orchestras/${id}`)).body);
  const until = async (id: number, ok: (d: OrchestraDetail) => boolean, what: string) => {
    for (let i = 0; i < 1000; i++) {
      const d = await detail(id);
      if (ok(d)) return d;
      await new Promise((r) => setTimeout(r, 5));
    }
    return assert.fail(`не дождались: ${what}`);
  };
  const ready = async (extra: object = {}) => {
    const r = await req("POST", `/api/projects/${pid}/orchestras`, { goal: GOAL, autopilot: true, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const o = OrchestraSchema.parse(r.body);
    return { o, d: await until(o.id, (x) => x.result.state === "ready", "итог готов") };
  };
  const sys = (d: OrchestraDetail) => d.messages.filter((m) => m.kind === "system").map((m) => m.text);
  return { app, db, bus, events, pid, fake, req, detail, until, ready, sys };
}

function spySwarm() {
  const started: Plan[] = [];
  return { started, swarm: { start: (p: Plan) => void started.push(p) } };
}

test("рой: launchSwarm — план approved, swarm.start, две страницы базы, оркестр swarm, сборка approved", async () => {
  const s = setup();
  const { o, d } = await s.ready();
  const planId = d.result.plan_id!;
  const spy = spySwarm();
  const board = createBoard({ db: s.db, bus: s.bus });
  s.events.length = 0;

  const res = launchSwarm({ db: s.db, bus: s.bus, board, swarm: spy.swarm }, o);

  assert.equal(getPlan(s.db, planId)!.status, "approved");
  assert.deepEqual(spy.started.map((p) => p.id), [planId]);
  assert.ok(listTasks(s.db, s.pid).every((t) => t.status !== "draft"), "черновики опубликованы");

  assert.equal(res.orchestra.status, "swarm");
  assert.equal(res.orchestra.plan_id, planId);
  assert.equal(res.orchestra.main_task_id, MAIN);
  assert.equal(res.build.status, "approved");
  assert.equal(getOrchestra(s.db, o.id)!.status, "swarm");
  assert.equal(latestOrchestraBuild(s.db, o.id)!.status, "approved");

  const pages = listPages(s.db, s.pid, { deleted: false });
  const spec = pages.find((p) => p.title === specPageTitle(o.id, GOAL))!;
  const contract = pages.find((p) => p.title === contractPageTitle(o.id, GOAL))!;
  assert.equal(spec.kind, "requirements");
  assert.equal(contract.kind, "free");
  assert.equal(spec.body, `# ТЗ\nлента\n\nГлавная задача: [[${MAIN}]]\n`);
  assert.equal(contract.body, `# Контракт\nGET /feed\n\nГлавная задача: [[${MAIN}]]\n`);
  assert.equal(spec.updated_by, "orchestra");
  assert.equal(spec.updated_by_kind, "agent");
  assert.equal(contract.updated_by, "orchestra");

  const kinds = s.events.map((e) => e.type);
  assert.equal(kinds.filter((k) => k === "kb.changed").length, 2);
  assert.ok(kinds.includes("orchestra.changed"));
  const after = await s.detail(o.id);
  assert.ok(
    s.sys(after).includes(
      `Рой запущен: главная задача ${MAIN}, 2 подзадач, до 2 исполнителей. ТЗ и контракт — в базе знаний`,
    ),
    s.sys(after).join("\n"),
  );

  // повторный запуск — 409, вторых страниц нет
  assert.throws(() => launchSwarm({ db: s.db, bus: s.bus, board, swarm: spy.swarm }, o), (e) => e instanceof BoardError && e.code === "conflict");
  assert.equal(spy.started.length, 1);
  assert.equal(listPages(s.db, s.pid, { deleted: false }).length, 2);
  await s.app.close();
});

test("рой: страница с тем же заголовком уже есть — обновляется, а не создаётся вторая", async () => {
  const s = setup();
  const { o } = await s.ready();
  const old = createPage(s.db, s.pid, { title: specPageTitle(o.id, GOAL), kind: "free", body: "старое" }, { name: "owner", kind: "owner" });
  launchSwarm({ db: s.db, bus: s.bus, board: createBoard({ db: s.db, bus: s.bus }), swarm: spySwarm().swarm }, o);
  const same = listPages(s.db, s.pid, { deleted: false }).filter((p) => p.title === specPageTitle(o.id, GOAL));
  assert.equal(same.length, 1);
  assert.equal(same[0]!.id, old.id);
  assert.equal(same[0]!.version, old.version + 1);
  assert.equal(same[0]!.kind, "requirements");
  assert.match(same[0]!.body, /лента/);
  await s.app.close();
});

test("рой: POST /swarm на готовом итоге → OrchestraDetail swarm; повтор — 409", async () => {
  const s = setup();
  const { o, d } = await s.ready();
  const res = await s.req("POST", `/api/orchestras/${o.id}/swarm`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = OrchestraDetailSchema.parse(res.body);
  assert.equal(after.orchestra.status, "swarm");
  assert.equal(after.orchestra.main_task_id, MAIN);
  assert.equal(after.build.status, "approved");
  assert.equal(getPlan(s.db, d.result.plan_id!)!.status, "approved");
  // настоящий рой стартовал: сборочная подзадача добавлена, главная ждёт подзадачи
  const main = listTasks(s.db, s.pid).find((t) => t.id === MAIN)!;
  assert.ok(SUBS.every((id) => main.depends_on.includes(id)), main.depends_on.join(","));
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/swarm`)).status, 409);
  assert.equal((await s.req("POST", `/api/orchestras/99999/swarm`)).status, 404);
  await s.app.close();
});

test("рой: итог не готов — 409, оркестр не меняется", async () => {
  const s = setup();
  const r = await s.req("POST", `/api/projects/${s.pid}/orchestras`, { goal: GOAL });
  const o = OrchestraSchema.parse(r.body);
  await s.until(o.id, (x) => x.messages.some((m) => m.text.startsWith("Жду одобрения")), "ожидание одобрения");
  const res = await s.req("POST", `/api/orchestras/${o.id}/swarm`);
  assert.equal(res.status, 409);
  assert.equal(getOrchestra(s.db, o.id)!.status, o.status);
  assert.equal(listPages(s.db, s.pid, { deleted: false }).length, 0);
  await s.app.close();
});

test("рой: план роя не утверждается (общий scope подзадач) — 409 с ошибкой плана, оркестр summary", async () => {
  const s = setup();
  s.fake.overlap = true;
  const { o, d } = await s.ready();
  const res = await s.req("POST", `/api/orchestras/${o.id}/swarm`);
  assert.equal(res.status, 409);
  assert.match((res.body as { message: string }).message, new RegExp(`План роя №${d.result.plan_id} не утверждён`));
  assert.equal(getOrchestra(s.db, o.id)!.status, "summary");
  assert.equal(getPlan(s.db, d.result.plan_id!)!.status, "ready");
  assert.equal(listPages(s.db, s.pid, { deleted: false }).length, 0);
  await s.app.close();
});
