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
import { listPlanTasks } from "../src/db/tasks.ts";
import { getOrchestra, updateOrchestra } from "../src/db/orchestra.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { buildApp } from "../src/api/app.ts";
import { CONTRACT_FILE, RESULT_DIR, SPEC_FILE } from "../src/orchestra/result-prompt.ts";
import { CONTINUE_TEXT, ENTER_TEXT } from "../src/orchestra/rounds.ts";
import { TEAM_APPROVED_TEXT } from "../src/orchestra/team.ts";

// Пересборка чата оркестра на итоге: «продолжить» и «с нуля», правки ролей, черновики прошлого итога, потолки.

const TOKEN = "t".repeat(32);
const ROLES: [string, "need" | "build"][] = [
  ["editor", "need"],
  ["backend", "build"],
];
const MAIN = "SPR-1-ORCH-ADD_FEED";
const SUBS = ["SPR-1-ORCH-ADD_FEED_API", "SPR-1-ORCH-ADD_FEED_SCREEN"];

function taskFile(id: string, parent?: string): string {
  return [
    "---",
    `id: ${id}`,
    `title: Задача ${id}`,
    ...(parent !== undefined ? [`parent: ${parent}`] : []),
    "priority: P1",
    `scope: ${parent !== undefined ? `src/${id}.ts` : "-"}`,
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
  /** Команда пишет team.json (нет — сбор команды не удаётся). */
  team: boolean;
  /** План итога ждёт этого обещания. */
  resultGate: Promise<void> | null;
  /** Счётчик ходов модератора по папке и части; тест чистит его перед пересборкой. */
  seen: Map<string, { need: number; build: number }>;
  teams: number;
  moderator: string[];
  replies: string[];
}

function engine(fake: Fake): EngineAdapter {
  return {
    name: "fake",
    async *run(job) {
      const dir = job.outDir!;
      const next = /next-\d+\.json/.exec(job.prompt);
      const reply = /reply-\d+-([a-z0-9-]+)\.json/.exec(job.prompt);
      const write = (file: string, body: unknown) => fs.writeFileSync(path.join(dir, file), typeof body === "string" ? body : JSON.stringify(body));
      if (job.prompt.includes("собираешь команду")) {
        fake.teams += 1;
        if (fake.team) {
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
        }
      } else if (next) {
        fake.moderator.push(job.prompt);
        const phase = job.prompt.includes("Часть чата: «что нужно»") ? "need" : "build";
        const s = fake.seen.get(dir) ?? { need: 0, build: 0 };
        fake.seen.set(dir, s);
        s[phase] += 1;
        const role = phase === "need" ? "editor" : "backend";
        write(next[0], s[phase] === 1 ? { speakers: [{ role, about: "по делу" }] } : { phase_done: { summary: `Итог ${phase}` } });
      } else if (reply) {
        fake.replies.push(reply[1]!);
        write(reply[0], reply[1] === "editor" ? { text: "Нужна лента", decisions: ["Лента — главная"] } : { text: "Сделаю API" });
      } else if (job.prompt.includes("Команда ролей (оркестр")) {
        if (fake.resultGate) await fake.resultGate;
        fs.mkdirSync(path.join(dir, RESULT_DIR), { recursive: true });
        write(path.join(RESULT_DIR, SPEC_FILE), "# ТЗ\nлента\n");
        write(path.join(RESULT_DIR, CONTRACT_FILE), "# Контракт\nGET /feed\n");
        write(`${MAIN}.md`, taskFile(MAIN));
        for (const id of SUBS) write(`${id}.md`, taskFile(id, MAIN));
        write("SUMMARY.md", "title: Лента\nготово\n");
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-rebuild-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const fake: Fake = { team: true, resultGate: null, seen: new Map(), teams: 0, moderator: [], replies: [] };
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    engines: { claude: engine(fake) },
    plansDir: path.join(root, "plans"),
    afterClose: () => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-11-27 10:00").id;
  const req = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const detail = async (id: number, build?: number) =>
    OrchestraDetailSchema.parse((await req("GET", `/api/orchestras/${id}${build !== undefined ? `?build=${build}` : ""}`)).body);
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
  const ready = (id: number) => until(id, (x) => x.result.state === "ready", "итог готов");
  const sys = (d: OrchestraDetail) => d.messages.filter((m) => m.kind === "system").map((m) => m.text);
  return { app, db, pid, fake, req, detail, until, create, ready, sys };
}

test("продолжить: тот же номер сборки, правки ролей, сообщение владельца, черновики итога удалены, чат снова до итога", async () => {
  const s = setup();
  const o = await s.create({ goal: "Новостной портал", autopilot: true });
  const first = await s.ready(o.id);
  const oldPlan = first.result.plan_id!;
  assert.equal(listPlanTasks(s.db, s.pid, oldPlan).length, 3);

  // правка роли на итоге
  const patch = await s.req("PATCH", `/api/orchestras/${o.id}/roles/editor`, { instruction: "Только содержание, не дизайн" });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));

  s.fake.seen.clear();
  const moderatorBefore = s.fake.moderator.length;
  const r = await s.req("POST", `/api/orchestras/${o.id}/rebuild`, { mode: "continue", text: "Без комментариев" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = OrchestraDetailSchema.parse(r.body);
  assert.equal(after.build.number, 1);
  assert.equal(after.build.plan_id, null);
  assert.equal(after.build.spec, "");
  assert.equal(after.build.contract, "");
  assert.equal(after.orchestra.status, "running");
  assert.equal(after.result.state, "none");
  assert.equal(getPlan(s.db, oldPlan)!.status, "discarded");
  assert.equal(listPlanTasks(s.db, s.pid, oldPlan).length, 0);

  const d = await s.ready(o.id);
  assert.notEqual(d.result.plan_id, oldPlan);
  assert.equal(d.build.number, 1);
  assert.deepEqual(d.builds, [{ number: 1, status: "summary" }]);
  assert.equal(d.roles.find((x) => x.key === "editor")!.instruction, "Только содержание, не дизайн");

  const owner = d.messages.find((m) => m.author === "owner")!;
  assert.equal(owner.text, "Без комментариев");
  const texts = s.sys(d);
  const cont = texts.indexOf(CONTINUE_TEXT);
  assert.ok(cont > texts.indexOf("Итог обсуждения готов."), texts.join("\n"));
  // после «продолжить» чат снова начинается с «что нужно», потом снова «Заходят» и новый итог
  assert.ok(texts.slice(cont).some((t) => t.startsWith(ENTER_TEXT)), texts.join("\n"));
  assert.ok(texts.slice(cont).includes("Итог обсуждения готов."), texts.join("\n"));
  const fresh = s.fake.moderator.slice(moderatorBefore);
  assert.ok(fresh.length > 0);
  assert.ok(fresh[0]!.includes("Часть чата: «что нужно»"));
  assert.ok(fresh[0]!.includes("Сейчас раунд 1 из 12"), "номер раунда в подсказке — от начала части");
  // номера раундов в сообщениях продолжают расти
  const contMsg = d.messages.find((m) => m.text === CONTINUE_TEXT)!;
  assert.ok(d.messages.filter((m) => m.id > contMsg.id).every((m) => m.round >= contMsg.round));
  assert.ok(d.messages.some((m) => m.id > contMsg.id && m.round > contMsg.round));
  await s.app.close();
});

test("с нуля: новая сборка с ролями прошлой и правками, прошлая — rebuilt и открывается ?build=1", async () => {
  const s = setup();
  const o = await s.create({ goal: "Новостной портал", autopilot: true });
  const first = await s.ready(o.id);
  const oldPlan = first.result.plan_id!;

  const url = (p: string) => `/api/orchestras/${o.id}/${p}`;
  assert.equal((await s.req("PATCH", url("roles/backend"), { instruction: "Только API", knowledge: ["kb:1"] })).status, 200);
  const added = await s.req("POST", url("roles"), {
    key: "ux",
    title: "Дизайнер",
    rights: "worker",
    phase: "need",
    instruction: "Решай про дизайн",
    model: { engine: "claude", id: "claude-sonnet-5-5" },
    knowledge: [],
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));

  const r = await s.req("POST", url("rebuild"), { mode: "fresh", text: "Сделайте проще" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = OrchestraDetailSchema.parse(r.body);
  assert.equal(after.build.number, 2);
  assert.deepEqual(after.builds, [
    { number: 1, status: "rebuilt" },
    { number: 2, status: "running" },
  ]);
  assert.equal(after.orchestra.status, "running");
  assert.equal(after.orchestra.plan_id, null);
  assert.deepEqual(
    after.messages.slice(0, 3).map((m) => `${m.author}/${m.kind}: ${m.text}`),
    [
      "orchestrator/system: Сборка 2 — с нуля",
      `orchestrator/system: ${TEAM_APPROVED_TEXT} владельцем (пересборка)`,
      "owner/message: Сделайте проще",
    ],
  );
  const roles = new Map(after.roles.map((x) => [x.key, x]));
  assert.deepEqual([...roles.keys()].sort(), ["backend", "editor", "ux"]);
  assert.equal(roles.get("backend")!.instruction, "Только API");
  assert.deepEqual(roles.get("backend")!.knowledge, ["kb:1"]);
  assert.equal(getPlan(s.db, oldPlan)!.status, "discarded");
  assert.equal(listPlanTasks(s.db, s.pid, oldPlan).length, 0);

  const d = await s.ready(o.id);
  assert.equal(d.build.number, 2);
  assert.deepEqual(d.builds, [
    { number: 1, status: "rebuilt" },
    { number: 2, status: "summary" },
  ]);
  assert.equal(s.fake.teams, 1, "команда заново не собирается");
  // в новой сборке потолки считаются заново — чат прошёл обе части
  assert.ok(s.sys(d).some((t) => t.startsWith(ENTER_TEXT)));

  const old = await s.detail(o.id, 1);
  assert.equal(old.build.status, "rebuilt");
  assert.match(old.build.summary, /^# Итог обсуждения/);
  assert.equal(old.build.plan_id, null);
  assert.ok(old.messages.some((m) => m.text === "Итог обсуждения готов."));
  assert.deepEqual(old.roles.map((x) => x.key).sort(), ["backend", "editor", "ux"]);
  await s.app.close();
});

test("продолжить после потолка раундов: потолок считается заново от начала новой части", async () => {
  const s = setup();
  const o = await s.create({ goal: "Портал", autopilot: true, max_rounds: 2 });
  const first = await s.ready(o.id);
  assert.ok(s.sys(first).includes("Достигнут потолок раундов (2) — итог по тому, что есть."), s.sys(first).join("\n"));
  const before = s.fake.moderator.length;
  const repliesBefore = s.fake.replies.length;

  s.fake.seen.clear();
  const r = await s.req("POST", `/api/orchestras/${o.id}/rebuild`, { mode: "continue" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!OrchestraDetailSchema.parse(r.body).messages.some((m) => m.author === "owner"), "пустой текст — без сообщения владельца");
  const d = await s.ready(o.id);
  assert.equal(d.orchestra.status, "summary");
  // два новых раунда: модератор и роль снова работали, а не упёрлись сразу в потолок
  assert.equal(s.fake.moderator.length - before, 2);
  assert.equal(s.fake.replies.length - repliesBefore, 1);
  const texts = s.sys(d);
  assert.equal(texts.filter((t) => t === "Достигнут потолок раундов (2) — итог по тому, что есть.").length, 2, texts.join("\n"));
  assert.equal(Math.max(...d.messages.map((m) => m.round)), 4);
  await s.app.close();
});

test("пересборка из running — 409; пока итог собирается — 409 и роли не правятся", async () => {
  const s = setup();
  const waiting = await s.create({ goal: "Портал" });
  await s.until(waiting.id, (x) => x.messages.some((m) => m.text.startsWith("Жду одобрения")), "ожидание одобрения");
  for (const mode of ["continue", "fresh"]) {
    assert.equal((await s.req("POST", `/api/orchestras/${waiting.id}/rebuild`, { mode })).status, 409);
  }

  let release!: () => void;
  s.fake.resultGate = new Promise((r) => (release = r));
  const o = await s.create({ goal: "Блог", autopilot: true });
  await s.until(o.id, (x) => x.result.state === "running", "итог собирается");
  const edit = await s.req("PATCH", `/api/orchestras/${o.id}/roles/editor`, { instruction: "x" });
  assert.equal(edit.status, 409);
  assert.match(edit.body.message, /собирается/);
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/rebuild`, { mode: "fresh" })).status, 409);
  release();
  await s.ready(o.id);
  assert.equal((await s.detail(o.id)).builds.length, 1);
  await s.app.close();
});

test("пересборка из failed: без команды — 409 с причиной; с командой — чат идёт", async () => {
  const s = setup();
  s.fake.team = false;
  const o = await s.create({ goal: "Портал", autopilot: true });
  await s.until(o.id, (x) => x.orchestra.status === "failed", "сбой команды");
  const bad = await s.req("POST", `/api/orchestras/${o.id}/rebuild`, { mode: "fresh" });
  assert.equal(bad.status, 409);
  assert.match(bad.body.message, /нет роли фазы need/);

  s.fake.team = true;
  const ok = await s.create({ goal: "Блог", autopilot: true });
  await s.ready(ok.id);
  updateOrchestra(s.db, ok.id, { status: "failed", updated: "2026-11-27 12:00:00" });
  s.fake.seen.clear();
  const r = await s.req("POST", `/api/orchestras/${ok.id}/rebuild`, { mode: "continue", text: "Ещё раз" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await s.until(ok.id, (x) => x.orchestra.status === "summary" && x.result.state === "ready", "итог после сбоя");
  assert.equal(getOrchestra(s.db, ok.id)!.status, "summary");
  await s.app.close();
});
