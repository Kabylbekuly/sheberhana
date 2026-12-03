import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, KB_OWNER } from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent, listAgents } from "../src/db/agents.ts";
import { getOrchestra, insertOrchestra, listOrchestraMessages, listOrchestraRoles, updateOrchestra } from "../src/db/orchestra.ts";
import { insertPage } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { TEAM_APPROVED_TEXT, agentForRole, approveTeam, assertTeamEditable, isTeamApproved, runTeam, teamDir } from "../src/orchestra/team.ts";
import type { TeamDeps } from "../src/orchestra/team.ts";

type T = { after: (fn: () => void | Promise<void>) => void };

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

/** Поддельный движок: пишет в outDir/team.json то, что вернёт `content` (null — ничего не пишет). */
function adapter(content: (job: EngineJob) => string | null, seen: EngineJob[] = []): EngineAdapter {
  return {
    name: "fake",
    async *run(job) {
      seen.push(job);
      const text = content(job);
      if (text !== null && job.outDir) fs.writeFileSync(path.join(job.outDir, "team.json"), text);
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

const role = (key: string, phase: string, over: Record<string, unknown> = {}) => ({
  key,
  title: `Роль ${key}`,
  rights: "worker",
  phase,
  instruction: `Инструкция ${key} под цель`,
  from_role: null,
  model: { engine: "claude", id: "claude-sonnet-5-5" },
  knowledge: ["docs/PLAN.md"],
  why: `зачем ${key}`,
  ...over,
});

const GOOD = JSON.stringify({
  roles: [
    role("editor", "need"),
    role("backend", "build", { from_role: "techlead" }),
    role("techlead-orch", "curate", { rights: "lead", model: { engine: "claude", id: "claude-opus-5-5" } }),
  ],
});

function setup(t: T, content: (job: EngineJob) => string | null, opts: { autopilot?: boolean } = {}, seen: EngineJob[] = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-team-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, {
    project_id: project.id,
    goal: "Новостной портал внутри Kelisti",
    autopilot: opts.autopilot ?? false,
    created: "2026-11-27 10:00:00",
  });
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const ready: number[] = [];
  const fake = adapter(content, seen);
  const deps: TeamDeps = {
    db,
    bus,
    plansDir: path.join(root, "plans"),
    engines: { claude: fake },
    lead: { adapter: fake, engine: "claude", model: "claude-opus-5-5", agent: "orchestra" },
    signal: new AbortController().signal,
    onTeamReady: (o) => ready.push(o.id),
  };
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, deps, orchestra, build, events, ready, root, project };
}

test("хороший team.json: роли в сборке, агенты созданы, сообщение «Команда», ждём одобрения", async (t) => {
  const seen: EngineJob[] = [];
  const s = setup(t, () => GOOD, {}, seen);
  const res = await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.roles.map((r) => r.key), ["editor", "backend", "techlead-orch"]);

  const roles = listOrchestraRoles(s.db, s.build.id);
  assert.equal(roles.length, 3);
  const backend = roles.find((r) => r.key === "backend")!;
  assert.equal(backend.phase, "build");
  assert.equal(backend.from_role, "techlead");
  assert.equal(backend.instruction, "Инструкция backend под цель");
  assert.deepEqual(backend.knowledge, ["docs/PLAN.md"]);
  const agent = listAgents(s.db).find((a) => a.id === backend.agent_id)!;
  assert.equal(agent.name, "backend-sonnet");
  assert.equal(agent.model, "claude-sonnet-5-5");
  assert.equal(agent.role, "worker");
  assert.ok(agent.role_id !== undefined);
  assert.equal(listAgents(s.db).find((a) => a.id === roles.find((r) => r.key === "editor")!.agent_id)!.role_id, undefined);

  const msgs = listOrchestraMessages(s.db, s.build.id);
  const team = msgs.find((m) => m.text.startsWith("Команда:"))!;
  assert.equal(team.kind, "system");
  assert.deepEqual(team.text.split("\n"), [
    "Команда:",
    "- Роль editor · claude-sonnet-5-5 — зачем editor",
    "- Роль backend · claude-sonnet-5-5 — зачем backend",
    "- Роль techlead-orch · claude-opus-5-5 — зачем techlead-orch",
  ]);
  assert.match(msgs[msgs.length - 1]!.text, /Жду одобрения/);
  assert.equal(isTeamApproved(s.db, s.build), false);
  assert.deepEqual(s.ready, []);
  assert.equal(getOrchestra(s.db, s.orchestra.id)!.status, "running");

  // папка и подсказка
  const dir = teamDir(path.join(s.root, "plans"), s.orchestra.id, s.build.number);
  assert.ok(fs.existsSync(path.join(dir, "team.json")));
  assert.equal(seen[0]!.outDir, dir);
  assert.match(seen[0]!.prompt, /Новостной портал внутри Kelisti/);
  assert.match(seen[0]!.prompt, /techlead/);
  assert.match(seen[0]!.prompt, /claude-sonnet-5-5/);
  assert.match(seen[0]!.prompt, /team\.json/);
  assert.ok(s.events.some((e) => e.type === "orchestra.message"));
});

test("повторный запуск: агент «роль × модель» не дублируется, роли заменяются", async (t) => {
  const s = setup(t, () => GOOD);
  await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  const agents = listAgents(s.db).length;
  const again = await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  assert.equal(again.ok, true, again.error);
  assert.equal(listAgents(s.db).length, agents);
  assert.equal(listOrchestraRoles(s.db, s.build.id).length, 3);
});

test("в подсказке: оценки агентов и страницы базы знаний", async (t) => {
  const seen: EngineJob[] = [];
  const s = setup(t, () => GOOD, {}, seen);
  insertPage(s.db, {
    project_id: s.project.id,
    parent_id: null,
    kind: "free",
    title: "Решения",
    body: "Текст",
    position: 0,
    author: KB_OWNER,
    author_kind: "owner",
    created: "2026-11-27 10:00:00",
  });
  await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  assert.match(seen[0]!.prompt, /Решения/);
  assert.equal(seen[0]!.kbDir, path.join(teamDir(path.join(s.root, "plans"), s.orchestra.id, 1), "knowledge"));
});

const failing: [string, () => string | null, RegExp][] = [
  ["файла нет", () => null, /не создан/],
  ["пустой файл", () => "  ", /пуст/],
  ["не JSON", () => "{oops", /не JSON/],
  ["нет роли build", () => JSON.stringify({ roles: [role("a", "need")] }), /build/],
  ["дубль ключа", () => JSON.stringify({ roles: [role("a", "need"), role("a", "build")] }), /повторяется/],
  [
    "модели нет в каталоге",
    () => JSON.stringify({ roles: [role("a", "need", { model: { engine: "claude", id: "nope" } }), role("b", "build")] }),
    /роль a: модели nope/,
  ],
  [
    "движка нет в сервисе",
    () => JSON.stringify({ roles: [role("a", "need", { model: { engine: "codex", id: "gpt" } }), role("b", "build")] }),
    /роль a: движка codex нет в сервисе/,
  ],
  [
    "from_role нет в справочнике",
    () => JSON.stringify({ roles: [role("a", "need", { from_role: "ghost" }), role("b", "build")] }),
    /from_role «ghost»/,
  ],
];

for (const [name, content, re] of failing) {
  test(`плохой файл (${name}): оркестр failed, system-сообщение с причиной, роли не созданы`, async (t) => {
    const s = setup(t, content);
    const res = await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
    assert.equal(res.ok, false);
    assert.match(res.error!, re);
    assert.equal(getOrchestra(s.db, s.orchestra.id)!.status, "failed");
    assert.equal(listOrchestraRoles(s.db, s.build.id).length, 0);
    const last = listOrchestraMessages(s.db, s.build.id).at(-1)!;
    assert.equal(last.kind, "system");
    assert.match(last.text, /^Не удалось собрать команду: /);
    assert.match(last.text, re);
    assert.deepEqual(s.ready, []);
    assert.ok(s.events.some((e) => e.type === "orchestra.changed" && e.orchestra.status === "failed"));
  });
}

test("автопилот: команда одобряется сама и сразу «команда готова»", async (t) => {
  const s = setup(t, () => GOOD, { autopilot: true });
  const res = await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(s.ready, [s.orchestra.id]);
  assert.equal(isTeamApproved(s.db, s.build), true);
  const texts = listOrchestraMessages(s.db, s.build.id).map((m) => m.text);
  assert.ok(texts.some((x) => x.startsWith(TEAM_APPROVED_TEXT) && x.includes("автопилот")));
  assert.ok(!texts.some((x) => /Жду одобрения/.test(x)));
});

test("одобрение владельцем: «команда готова» один раз, повтор и недостающие роли — 409", async (t) => {
  const s = setup(t, () => GOOD);
  assert.throws(() => approveTeam(s.db, s.deps.bus, s.orchestra, s.build, "owner", s.deps.onTeamReady), /need/);
  await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  assert.deepEqual(s.ready, []);
  const roles = approveTeam(s.db, s.deps.bus, s.orchestra, s.build, "owner", s.deps.onTeamReady);
  assert.equal(roles.length, 3);
  assert.deepEqual(s.ready, [s.orchestra.id]);
  assert.throws(() => approveTeam(s.db, s.deps.bus, s.orchestra, s.build, "owner", s.deps.onTeamReady), /уже одобрена/);
  assert.deepEqual(s.ready, [s.orchestra.id]);
});

test("остановленный запуск: оркестр и роли не меняются", async (t) => {
  const ctrl = new AbortController();
  const s = setup(t, () => GOOD);
  const stopping: EngineAdapter = {
    name: "fake",
    async *run() {
      ctrl.abort();
      yield { type: "end", exit_code: null, error: "остановлен" };
    },
  };
  const deps: TeamDeps = { ...s.deps, signal: ctrl.signal, lead: { ...s.deps.lead, adapter: stopping } };
  const res = await runTeam(deps, { orchestra: s.orchestra, build: s.build });
  assert.equal(res.stopped, true);
  assert.equal(getOrchestra(s.db, s.orchestra.id)!.status, "running");
  assert.equal(listOrchestraRoles(s.db, s.build.id).length, 0);
});

test("assertTeamEditable: до одобрения можно, после — 409; на итоге можно, пока итог не собирается", async (t) => {
  const s = setup(t, () => GOOD);
  const at = "2026-11-27 11:00:00";
  const editable = (state?: "none" | "running" | "ready" | "failed") => {
    try {
      assertTeamEditable(s.db, getOrchestra(s.db, s.orchestra.id)!, s.build, state);
      return "ok";
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.equal(editable(), "ok");
  await runTeam(s.deps, { orchestra: s.orchestra, build: s.build });
  approveTeam(s.db, s.deps.bus, getOrchestra(s.db, s.orchestra.id)!, s.build, "owner");
  assert.match(editable(), /уже одобрена/);
  updateOrchestra(s.db, s.orchestra.id, { status: "summary", updated: at });
  assert.equal(editable(), "ok");
  assert.equal(editable("none"), "ok");
  assert.equal(editable("ready"), "ok");
  assert.equal(editable("failed"), "ok");
  assert.match(editable("running"), /собирается/);
  for (const status of ["swarm", "stopped", "approved"] as const) {
    updateOrchestra(s.db, s.orchestra.id, { status, updated: at });
    assert.match(editable(), /менять роли нельзя/);
  }
});

test("имя агента занято другим — роль получает агента с суффиксом, а не ошибку", () => {
  const db = openDb(":memory:");
  const model = { id: 1, provider: "anthropic", model_id: "claude-sonnet-5-5", name: "Sonnet", connection: "subscription" } as never;
  insertAgent(db, { name: "skeptic-sonnet", role: "reviewer", engine: "claude", model: "other-model", allowed_commands: [] });
  const role = { key: "skeptic", rights: "worker" as const, from_role: null };
  const first = agentForRole(db, role, "claude", model);
  assert.equal(first.name, "skeptic-sonnet-2");
  assert.equal(agentForRole(db, role, "claude", model).id, first.id, "тот же агент находится повторно");
  const other = agentForRole(db, role, "codex", model);
  assert.equal(other.name, "skeptic-sonnet-3");
  db.close();
});
