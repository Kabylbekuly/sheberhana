import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, OrchestraDetailSchema, OrchestraSchema } from "@sheberhana/shared";
import type { EngineEvent, OrchestraDetail } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTasks } from "../src/db/tasks.ts";
import { insertOrchestraMessage, latestOrchestraBuild } from "../src/db/orchestra.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { buildApp } from "../src/api/app.ts";
import { swarmInfo } from "../src/planning/swarm-store.ts";
import { CONTRACT_FILE, RESULT_DIR, SPEC_FILE } from "../src/orchestra/result-prompt.ts";
import { CHAT_FILE } from "../src/orchestra/chat-file.ts";
import { teamDir } from "../src/orchestra/team.ts";

// Итог чата оркестра → план через планировщик (поддельный движок): ТЗ, контракт, задачи, повтор сборки.

const TOKEN = "t".repeat(32);
const ROLES: [string, "need" | "build"][] = [
  ["editor", "need"],
  ["backend", "build"],
];
const MAIN = "SPR-1-ORCH-ADD_FEED";
const SUBS = ["SPR-1-ORCH-ADD_FEED_API", "SPR-1-ORCH-ADD_FEED_SCREEN"];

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
  /** Что пишет техлид плана итога: всё, только задачи (без ТЗ и контракта) или ничего. */
  plan: "full" | "tasks" | "none";
  /** Подзадачи с общим scope — план роя не утвердится. */
  overlap: boolean;
  /** Обычный план (не итог) ждёт этого обещания. */
  gate: Promise<void> | null;
  prompts: string[];
}

/** Поддельный движок: команда, модератор, роли — как в orchestra-rounds; техлид итога пишет файлы плана. */
function engine(fake: Fake): EngineAdapter {
  const seen = new Map<string, { need: number; build: number }>();
  return {
    name: "fake",
    async *run(job) {
      const dir = job.outDir!;
      const next = /next-\d+\.json/.exec(job.prompt);
      const reply = /reply-\d+-([a-z0-9-]+)\.json/.exec(job.prompt);
      const write = (file: string, body: unknown) => fs.writeFileSync(path.join(dir, file), typeof body === "string" ? body : JSON.stringify(body));
      if (job.prompt.includes("собираешь команду")) {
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
        fake.prompts.push(job.prompt);
        if (fake.plan !== "none") {
          if (fake.plan === "full") {
            fs.mkdirSync(path.join(dir, RESULT_DIR), { recursive: true });
            write(path.join(RESULT_DIR, SPEC_FILE), "# ТЗ\nлента\n");
            write(path.join(RESULT_DIR, CONTRACT_FILE), "# Контракт\nGET /feed\n");
          }
          write(`${MAIN}.md`, taskFile(MAIN));
          for (const id of SUBS) write(`${id}.md`, taskFile(id, MAIN, fake.overlap ? "src/feed.ts" : undefined));
          write("SUMMARY.md", "title: Лента\nготово\n");
        }
      } else if (fake.gate) {
        await fake.gate;
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup(opts: { plansDir?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-result-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const fake: Fake = { plan: "full", overlap: false, gate: null, prompts: [] };
  const plansDir = path.join(root, "plans");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    engines: { claude: engine(fake) },
    ...(opts.plansDir !== false ? { plansDir } : {}),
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
  const create = async (payload: object) => {
    const r = await req("POST", `/api/projects/${pid}/orchestras`, payload);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return OrchestraSchema.parse(r.body);
  };
  const sys = (d: OrchestraDetail) => d.messages.filter((m) => m.kind === "system").map((m) => m.text);
  return { app, db, pid, fake, plansDir, req, detail, until, create, sys };
}

test("итог: после «Итог обсуждения готов» план task с parallel 2 → ТЗ, контракт, задачи, состояние running → ready", async () => {
  const s = setup();
  const o = await s.create({ goal: "Новостной портал", autopilot: true });
  const seen: string[] = [];
  const d = await s.until(
    o.id,
    (x) => {
      seen.push(x.result.state);
      return x.result.state === "ready";
    },
    "итог готов",
  );
  assert.ok(seen.includes("running") || seen.includes("none"), seen.join(","));
  assert.equal(d.orchestra.status, "summary");

  const planId = d.result.plan_id!;
  assert.equal(d.build.plan_id, planId);
  const plan = getPlan(s.db, planId)!;
  assert.equal(plan.kind, "task");
  assert.equal(plan.status, "ready", plan.error);
  assert.equal(swarmInfo(s.db, planId).parallel, 2);
  assert.deepEqual(listTasks(s.db, s.pid).map((t) => t.id).sort(), [MAIN, ...SUBS].sort());

  assert.equal(d.build.spec, "# ТЗ\nлента\n");
  assert.equal(d.build.contract, "# Контракт\nGET /feed\n");
  const texts = s.sys(d);
  const ready = texts.indexOf("Итог обсуждения готов.");
  const startAt = texts.indexOf(`Собираю итог: ТЗ, контракт и задачи (план №${planId})`);
  const doneAt = texts.indexOf(`Итог готов: ТЗ, контракт и 3 задач (план №${planId})`);
  assert.ok(ready >= 0 && startAt > ready && doneAt > startAt, texts.join("\n"));

  // задание техлиду: итог обсуждения и chat.md папки сборки
  const prompt = s.fake.prompts[0]!;
  const chat = path.join(teamDir(s.plansDir, o.id, 1), CHAT_FILE);
  assert.ok(prompt.includes(chat));
  assert.ok(fs.existsSync(chat));
  assert.ok(prompt.includes("# Итог обсуждения"));
  assert.ok(prompt.includes("sop_draft"));
  assert.ok(prompt.includes("Лента — главная"));
  assert.ok(prompt.includes("один и тот же контракт API/таблиц"));
  assert.ok(prompt.includes("непересекающийся scope"));

  // готовый итог повторить нельзя
  const again = await s.req("POST", `/api/orchestras/${o.id}/result`);
  assert.equal(again.status, 409);
  assert.equal(s.fake.prompts.length, 1);
  await s.app.close();
});

test("OBJECTION изменяет блок SOP в обоих GET; чужой проект не получает сборку", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  const o = await s.create({ goal: "Портал" });
  const initial = await s.until(o.id, (d) => d.roles.length > 0, "команда");
  for (const text of ["OBJECTION: contract: GET /old", "OBJECTION: contract: GET /feed → {items: []}; таблица feed(id, title)"]) {
    insertOrchestraMessage(s.db, { build_id: initial.build.id, author: "backend", kind: "message", text,
      round: 1, created: "2026-11-29 10:00:00" });
  }
  const res = await s.req("GET", `/api/projects/${s.pid}/orchestras/${o.id}`);
  assert.equal(res.status, 200);
  const d = OrchestraDetailSchema.parse(res.body);
  assert.deepEqual(d.build.sop_draft?.contract, ["GET /feed → {items: []}; таблица feed(id, title)"]);
  assert.deepEqual(d.build.sop_draft?.spec, ["Портал"]);
  assert.equal(d.build.sop_draft?.revision, 2);
  assert.deepEqual((await s.detail(o.id)).build.sop_draft, d.build.sop_draft);
  const other = insertProject(s.db, CreateProjectSchema.parse({ name: "other", path: s.plansDir }), "2026-11-29 10:00");
  assert.equal((await s.req("GET", `/api/projects/${other.id}/orchestras/${o.id}`)).status, 404);
});

test("итог: заняты все 3 места планов — «Итог не собран» с номерами идущих, повтор через POST — готово", async () => {
  const s = setup();
  let release!: () => void;
  s.fake.gate = new Promise((r) => (release = r));
  const busyIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    // одна цель не запускается дважды (17af5d5) — каждому занятому месту своя
    const busy = await s.req("POST", `/api/projects/${s.pid}/plans`, { goal: `Другая работа ${i}` });
    assert.equal(busy.status, 201, JSON.stringify(busy.body));
    busyIds.push((busy.body as { id: number }).id);
  }

  const o = await s.create({ goal: "Портал", autopilot: true });
  const failed = await s.until(o.id, (x) => s.sys(x).some((t) => t.startsWith("Итог не собран")), "итог не собран");
  assert.ok(
    s.sys(failed).includes(`Итог не собран: в проекте уже идут 3 плана (${busyIds.map((id) => `№${id}`).join(", ")})`),
    s.sys(failed).join("\n"),
  );
  assert.equal(failed.result.state, "none");
  assert.equal(failed.build.plan_id, null);

  // чужие планы закончились — повтор через POST
  release();
  for (let i = 0; i < 1000 && busyIds.some((id) => getPlan(s.db, id)!.status === "running"); i++) await new Promise((r) => setTimeout(r, 5));

  const res = await s.req("POST", `/api/orchestras/${o.id}/result`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = OrchestraDetailSchema.parse(res.body);
  assert.notEqual(after.result.state, "none");
  assert.ok(after.result.plan_id !== null);
  const d = await s.until(o.id, (x) => x.result.state === "ready", "итог после повтора");
  assert.equal(d.build.spec, "# ТЗ\nлента\n");
  await s.app.close();
});

test("итог: план без ТЗ и контракта — пустые поля и строка в сообщении", async () => {
  const s = setup();
  s.fake.plan = "tasks";
  const o = await s.create({ goal: "Портал", autopilot: true });
  const d = await s.until(o.id, (x) => x.result.state === "ready", "итог");
  assert.equal(d.build.spec, "");
  assert.equal(d.build.contract, "");
  const last = s.sys(d).find((t) => t.startsWith("Итог готов"))!;
  assert.match(last, /Файла result\/SPEC\.md нет — ТЗ пусто\./);
  assert.match(last, /Файла result\/CONTRACT\.md нет — контракт пуст\./);
  await s.app.close();
});

test("итог: план не удался — failed с причиной, повтор разрешён и собирается", async () => {
  const s = setup();
  s.fake.plan = "none";
  const o = await s.create({ goal: "Портал", autopilot: true });
  const d = await s.until(o.id, (x) => x.result.state === "failed", "итог не собран");
  assert.notEqual(d.result.error, "");
  assert.ok(s.sys(d).includes(`Итог не собран: ${d.result.error}`), s.sys(d).join("\n"));
  const firstPlan = d.result.plan_id!;

  s.fake.plan = "full";
  const res = await s.req("POST", `/api/orchestras/${o.id}/result`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const ready = await s.until(o.id, (x) => x.result.state === "ready", "итог после повтора");
  assert.notEqual(ready.result.plan_id, firstPlan);
  assert.equal(latestOrchestraBuild(s.db, o.id)!.plan_id, ready.result.plan_id);
  await s.app.close();
});

test("итог: autopilot_swarm — итог готов, рой запускается сам: план approved, оркестр swarm", async () => {
  const s = setup();
  const o = await s.create({ goal: "Портал", autopilot: true, autopilot_swarm: true });
  const d = await s.until(o.id, (x) => x.orchestra.status === "swarm", "рой запущен");
  assert.equal(d.orchestra.main_task_id, MAIN);
  assert.equal(d.build.status, "approved");
  assert.equal(getPlan(s.db, d.orchestra.plan_id!)!.status, "approved");
  const texts = s.sys(d);
  const readyAt = texts.findIndex((t) => t.startsWith("Итог готов"));
  const swarmAt = texts.findIndex((t) => t.startsWith("Рой запущен: главная задача"));
  assert.ok(readyAt >= 0 && swarmAt > readyAt, texts.join("\n"));
  await s.app.close();
});

test("итог: autopilot_swarm и план роя не утверждается — «Рой не запущен: …», оркестр summary", async () => {
  const s = setup();
  s.fake.overlap = true;
  const o = await s.create({ goal: "Портал", autopilot: true, autopilot_swarm: true });
  const d = await s.until(o.id, (x) => s.sys(x).some((t) => t.startsWith("Рой не запущен")), "рой не запущен");
  assert.equal(d.orchestra.status, "summary");
  assert.equal(d.result.state, "ready");
  assert.ok(s.sys(d).some((t) => t.startsWith(`Рой не запущен: План роя №${d.result.plan_id} не утверждён`)), s.sys(d).join("\n"));
  await s.app.close();
});

test("итог: без autopilot_swarm рой сам не запускается", async () => {
  const s = setup();
  const o = await s.create({ goal: "Портал", autopilot: true });
  await s.until(o.id, (x) => x.result.state === "ready", "итог");
  await new Promise((r) => setTimeout(r, 20));
  const d = await s.detail(o.id);
  assert.equal(d.orchestra.status, "summary");
  assert.equal(getPlan(s.db, d.result.plan_id!)!.status, "ready");
  await s.app.close();
});

test("итог: POST в другом статусе оркестра — 409; не найден — 404", async () => {
  const s = setup();
  const o = await s.create({ goal: "Портал" });
  await s.until(o.id, (x) => x.messages.some((m) => m.text.startsWith("Жду одобрения")), "ожидание одобрения");
  const res = await s.req("POST", `/api/orchestras/${o.id}/result`);
  assert.equal(res.status, 409);
  assert.equal((await s.detail(o.id)).result.state, "none");
  assert.equal((await s.req("POST", `/api/orchestras/99999/result`)).status, 404);
  await s.app.close();
});

test("итог: без папки планов сервис работает как раньше — result none, POST 409", async () => {
  const s = setup({ plansDir: false });
  const o = await s.create({ goal: "Портал", autopilot: true });
  const d = await s.detail(o.id);
  assert.equal(d.orchestra.status, "running");
  assert.deepEqual(d.result, { state: "none", plan_id: null, error: "" });
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/result`)).status, 409);
  await s.app.close();
});
