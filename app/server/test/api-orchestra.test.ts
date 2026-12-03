import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineAdapter } from "../src/engines/types.ts";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  OrchestraDetailSchema,
  OrchestraListItemSchema,
  OrchestraMessageSchema,
  OrchestraSchema,
  ServerEventSchema,
} from "@sheberhana/shared";
import type { OrchestraDetail, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  createOrchestraBuild,
  insertOrchestraRole,
  latestOrchestraBuild,
  updateOrchestra,
  updateOrchestraBuild,
} from "../src/db/orchestra.ts";

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00").id;
  const pid = mk("demo");
  const otherPid = mk("other");
  const req = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const create = async (goal = "Сделать сайт") => {
    const r = await req("POST", `/api/projects/${pid}/orchestras`, { goal });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return OrchestraSchema.parse(r.body);
  };
  return { db, app, bus, events, pid, otherPid, req, create };
}

test("создание: running, сборка №1, системное сообщение и события", async () => {
  const s = setup();
  const o = await s.create("Сделать сайт");
  assert.equal(o.status, "running");
  assert.equal(o.project_id, s.pid);
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.equal(d.build.number, 1);
  assert.equal(d.build.status, "running");
  assert.deepEqual(d.builds, [{ number: 1, status: "running" }]);
  assert.equal(d.messages.length, 1);
  assert.equal(d.messages[0]!.kind, "system");
  assert.equal(d.messages[0]!.text, "Оркестр создан: Сделать сайт");
  assert.deepEqual(s.events.map((e) => e.type), ["orchestra.changed", "orchestra.message"]);
  await s.app.close();
});

test("создание: пустая цель — 400, нет проекта — 404", async () => {
  const s = setup();
  assert.equal((await s.req("POST", `/api/projects/${s.pid}/orchestras`, { goal: "  " })).status, 400);
  assert.equal((await s.req("POST", "/api/projects/999/orchestras", { goal: "x" })).status, 404);
  await s.app.close();
});

test("список: цель, статус, номер сборки, число сообщений; чужой проект не виден", async () => {
  const s = setup();
  const o = await s.create("Цель А");
  const list = (await s.req("GET", `/api/projects/${s.pid}/orchestras`)).body.map((x: unknown) =>
    OrchestraListItemSchema.parse(x),
  );
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, o.id);
  assert.equal(list[0]!.goal, "Цель А");
  assert.equal(list[0]!.build, 1);
  assert.equal(list[0]!.messages, 1);
  const other = await s.req("GET", `/api/projects/${s.otherPid}/orchestras`);
  assert.deepEqual(other.body, []);
  await s.app.close();
});

test("GET оркестра: несуществующий — 404, ?build=<n> выбирает другую сборку", async () => {
  const s = setup();
  const o = await s.create();
  assert.equal((await s.req("GET", "/api/orchestras/999")).status, 404);
  assert.equal((await s.req("GET", "/api/orchestras/abc")).status, 404);
  createOrchestraBuild(s.db, o.id, "2026-11-27 10:00:00");
  const cur = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.equal(cur.build.number, 2);
  assert.equal(cur.messages.length, 0);
  assert.deepEqual(cur.builds.map((b) => b.status), ["rebuilt", "running"]);
  const first = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}?build=1`)).body);
  assert.equal(first.build.number, 1);
  assert.equal(first.messages.length, 1);
  assert.equal((await s.req("GET", `/api/orchestras/${o.id}?build=7`)).status, 404);
  assert.equal((await s.req("GET", `/api/orchestras/${o.id}?build=x`)).status, 400);
  await s.app.close();
});

test("сообщение владельца: сохраняется, шлёт событие, догрузка after", async () => {
  const s = setup();
  const o = await s.create();
  s.events.length = 0;
  const r = await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "  привет  " });
  assert.equal(r.status, 201);
  const m = OrchestraMessageSchema.parse(r.body);
  assert.equal(m.author, "owner");
  assert.equal(m.text, "привет");
  assert.deepEqual(m.to, []);
  assert.equal(s.events.length, 1);
  const ev = s.events[0]!;
  assert.equal(ev.type, "orchestra.message");
  if (ev.type === "orchestra.message") {
    assert.equal(ev.orchestra_id, o.id);
    assert.equal(ev.build, 1);
    assert.equal(ev.project_id, s.pid);
    assert.equal(ev.message.id, m.id);
  }
  const all = (await s.req("GET", `/api/orchestras/${o.id}/messages`)).body;
  assert.equal(all.length, 2);
  const after = (await s.req("GET", `/api/orchestras/${o.id}/messages?after=${all[0].id}`)).body;
  assert.deepEqual(after.map((x: { id: number }) => x.id), [m.id]);
  assert.equal((await s.req("GET", `/api/orchestras/${o.id}/messages?after=zzz`)).status, 400);
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: " " })).status, 400);
  await s.app.close();
});

test("неверный адресат — 400; роль текущей сборки — можно", async () => {
  const s = setup();
  const o = await s.create();
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  insertOrchestraRole(s.db, { build_id: d.build.id, key: "ceo", title: "CEO", rights: "lead", phase: "need" });
  const bad = await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "x", to: ["nobody"] });
  assert.equal(bad.status, 400);
  assert.equal(ApiErrorSchema.parse(bad.body).error, "bad_request");
  const ok = await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "x", to: ["ceo"] });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body.to, ["ceo"]);
  // роль есть только в сборке №1 — в новой её нет
  createOrchestraBuild(s.db, o.id, "2026-11-27 10:00:00", { copyRoles: false });
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "x", to: ["ceo"] })).status, 400);
  await s.app.close();
});

test("пауза, продолжить, остановка: статусы оркестра и сборки, события, 409", async () => {
  const s = setup();
  const o = await s.create();
  const url = (a: string) => `/api/orchestras/${o.id}/${a}`;
  assert.equal((await s.req("POST", url("resume"))).status, 409);
  s.events.length = 0;
  const p = await s.req("POST", url("pause"));
  assert.equal(p.status, 200);
  assert.equal(OrchestraSchema.parse(p.body).status, "paused");
  assert.equal(s.events.at(-1)?.type, "orchestra.changed");
  let d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.equal(d.build.status, "paused");
  assert.equal((await s.req("POST", url("pause"))).status, 409);
  const r = await s.req("POST", url("resume"));
  assert.equal(OrchestraSchema.parse(r.body).status, "running");
  const st = await s.req("POST", url("stop"));
  assert.equal(OrchestraSchema.parse(st.body).status, "stopped");
  d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.equal(d.build.status, "stopped");
  assert.equal((await s.req("POST", url("resume"))).status, 409);
  assert.equal((await s.req("POST", url("pause"))).status, 409);
  assert.equal((await s.req("POST", url("stop"))).status, 409);
  const msg = await s.req("POST", url("messages"), { text: "ещё" });
  assert.equal(msg.status, 409);
  assert.equal(ApiErrorSchema.parse(msg.body).error, "conflict");
  assert.equal((await s.req("POST", "/api/orchestras/999/pause")).status, 404);
  await s.app.close();
});

test("без токена — 401", async () => {
  const s = setup();
  const o = await s.create();
  for (const [method, url] of [
    ["GET", `/api/projects/${s.pid}/orchestras`],
    ["POST", `/api/projects/${s.pid}/orchestras`],
    ["GET", `/api/orchestras/${o.id}`],
    ["GET", `/api/orchestras/${o.id}/messages`],
    ["POST", `/api/orchestras/${o.id}/messages`],
    ["POST", `/api/orchestras/${o.id}/pause`],
    ["POST", `/api/orchestras/${o.id}/resume`],
    ["POST", `/api/orchestras/${o.id}/stop`],
  ] as const) {
    const res = await s.app.inject({ method, url, payload: {} });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
  }
  await s.app.close();
});

const NEW_ROLE = {
  key: "editor",
  title: "Редактор",
  rights: "worker",
  phase: "need",
  instruction: "Проверяй тексты",
  model: { engine: "claude", id: "claude-sonnet-5-5" },
  knowledge: ["kb:1"],
};

async function withTeam(s: ReturnType<typeof setup>) {
  const o = await s.create();
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  insertOrchestraRole(s.db, { build_id: d.build.id, key: "editor", title: "Редактор", rights: "worker", phase: "need" });
  insertOrchestraRole(s.db, { build_id: d.build.id, key: "backend", title: "Бэкенд", rights: "worker", phase: "build" });
  return { o, url: (p: string) => `/api/orchestras/${o.id}/${p}` };
}

test("одобрение команды: сообщение system, повторно — 409", async () => {
  const s = setup();
  const { url } = await withTeam(s);
  const r = await s.req("POST", url("team/approve"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = OrchestraDetailSchema.parse(r.body);
  const last = d.messages.at(-1)!;
  assert.equal(last.kind, "system");
  assert.match(last.text, /^Команда одобрена/);
  assert.ok(s.events.some((e) => e.type === "orchestra.message" && e.message.text.startsWith("Команда одобрена")));
  const again = await s.req("POST", url("team/approve"));
  assert.equal(again.status, 409);
  assert.equal(ApiErrorSchema.parse(again.body).error, "conflict");
  assert.equal((await s.req("POST", "/api/orchestras/999/team/approve")).status, 404);
  await s.app.close();
});

test("одобрение: без ролей или без build — 409 с причиной; остановленный — 409", async () => {
  const s = setup();
  const o = await s.create();
  const empty = await s.req("POST", `/api/orchestras/${o.id}/team/approve`);
  assert.equal(empty.status, 409);
  assert.match(ApiErrorSchema.parse(empty.body).message, /need/);
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  insertOrchestraRole(s.db, { build_id: d.build.id, key: "editor", title: "Р", rights: "worker", phase: "need" });
  const noBuild = await s.req("POST", `/api/orchestras/${o.id}/team/approve`);
  assert.match(ApiErrorSchema.parse(noBuild.body).message, /build/);
  await s.req("POST", `/api/orchestras/${o.id}/stop`);
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/team/approve`)).status, 409);
  await s.app.close();
});

test("правка роли до одобрения: инструкция, знания, фаза, модель (агент создаётся)", async () => {
  const s = setup();
  const { url } = await withTeam(s);
  const r = await s.req("PATCH", url("roles/backend"), {
    instruction: "Пиши API новостей",
    knowledge: ["kb:2", "docs/PLAN.md"],
    phase: "curate",
    model: { engine: "claude", id: "claude-opus-5-5" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.instruction, "Пиши API новостей");
  assert.deepEqual(r.body.knowledge, ["kb:2", "docs/PLAN.md"]);
  assert.equal(r.body.phase, "curate");
  assert.ok(typeof r.body.agent_id === "number");
  const again = await s.req("PATCH", url("roles/backend"), { model: { engine: "claude", id: "claude-opus-5-5" } });
  assert.equal(again.body.agent_id, r.body.agent_id);

  const badModel = await s.req("PATCH", url("roles/backend"), { model: { engine: "claude", id: "nope" } });
  assert.equal(badModel.status, 400);
  assert.match(ApiErrorSchema.parse(badModel.body).message, /нет в каталоге/);
  assert.equal((await s.req("PATCH", url("roles/backend"), {})).status, 400);
  assert.equal((await s.req("PATCH", url("roles/backend"), { title: "x" })).status, 400);
  assert.equal((await s.req("PATCH", url("roles/ghost"), { phase: "build" })).status, 404);
  await s.app.close();
});

test("убрать роль и добавить свою", async () => {
  const s = setup();
  const { o, url } = await withTeam(s);
  assert.equal((await s.req("DELETE", url("roles/editor"))).status, 204);
  assert.equal((await s.req("DELETE", url("roles/editor"))).status, 404);
  const added = await s.req("POST", url("roles"), NEW_ROLE);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.key, "editor");
  assert.equal(added.body.from_role, null);
  assert.ok(typeof added.body.agent_id === "number");
  assert.equal((await s.req("POST", url("roles"), NEW_ROLE)).status, 409);
  assert.equal((await s.req("POST", url("roles"), { ...NEW_ROLE, key: "x", model: { engine: "claude", id: "nope" } })).status, 400);
  assert.equal((await s.req("POST", url("roles"), { ...NEW_ROLE, key: "x", from_role: "ghost" })).status, 400);
  assert.equal((await s.req("POST", url("roles"), { key: "BAD" })).status, 400);
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.deepEqual(d.roles.map((x) => x.key).sort(), ["backend", "editor"]);
  await s.app.close();
});

test("после одобрения роли менять нельзя — 409", async () => {
  const s = setup();
  const { url } = await withTeam(s);
  await s.req("POST", url("team/approve"));
  assert.equal((await s.req("PATCH", url("roles/backend"), { phase: "review" })).status, 409);
  assert.equal((await s.req("DELETE", url("roles/backend"))).status, 409);
  assert.equal((await s.req("POST", url("roles"), { ...NEW_ROLE, key: "extra" })).status, 409);
  await s.app.close();
});

/** Оркестр с одобренной командой, дошедший до итога (статус summary у оркестра и сборки). */
async function atSummary(s: ReturnType<typeof setup>) {
  const t = await withTeam(s);
  await s.req("POST", t.url("team/approve"));
  const b = latestOrchestraBuild(s.db, t.o.id)!;
  updateOrchestraBuild(s.db, b.id, { status: "summary", summary: "# Итог обсуждения", updated: "2026-11-27 11:00:00" });
  updateOrchestra(s.db, t.o.id, { status: "summary", updated: "2026-11-27 11:00:00" });
  return t;
}

test("на итоге (summary) роли можно править, убирать и добавлять", async () => {
  const s = setup();
  const { o, url } = await atSummary(s);
  const r = await s.req("PATCH", url("roles/backend"), { instruction: "Только API", knowledge: ["kb:3"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.instruction, "Только API");
  const model = await s.req("PATCH", url("roles/backend"), { model: { engine: "claude", id: "claude-opus-5-5" } });
  assert.equal(model.status, 200, JSON.stringify(model.body));
  assert.equal((await s.req("DELETE", url("roles/editor"))).status, 204);
  assert.equal((await s.req("POST", url("roles"), NEW_ROLE)).status, 201);
  const d = OrchestraDetailSchema.parse((await s.req("GET", `/api/orchestras/${o.id}`)).body);
  assert.equal(d.orchestra.status, "summary");
  assert.deepEqual(d.roles.map((x) => x.key).sort(), ["backend", "editor"]);
  assert.equal(d.roles.find((x) => x.key === "editor")!.instruction, "Проверяй тексты");
  await s.app.close();
});

test("rebuild: из running, swarm, stopped — 409; неверное тело — 400; нет оркестра — 404", async () => {
  const s = setup();
  const { o, url } = await atSummary(s);
  assert.equal((await s.req("POST", url("rebuild"), { mode: "other" })).status, 400);
  assert.equal((await s.req("POST", url("rebuild"), {})).status, 400);
  assert.equal((await s.req("POST", "/api/orchestras/999/rebuild", { mode: "continue" })).status, 404);
  for (const status of ["running", "swarm", "stopped"] as const) {
    updateOrchestra(s.db, o.id, { status, updated: "2026-11-27 11:01:00" });
    const r = await s.req("POST", url("rebuild"), { mode: "continue" });
    assert.equal(r.status, 409, status);
    assert.equal(ApiErrorSchema.parse(r.body).error, "conflict");
  }
  await s.app.close();
});

test("rebuild continue через API: та же сборка, сообщение владельца и «Продолжение обсуждения», running", async () => {
  const s = setup();
  const { o, url } = await atSummary(s);
  const r = await s.req("POST", url("rebuild"), { mode: "continue", text: "  Без дизайна  " });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = OrchestraDetailSchema.parse(r.body);
  assert.equal(d.orchestra.status, "running");
  assert.equal(d.build.number, 1);
  assert.equal(d.build.status, "running");
  const tail = d.messages.slice(-2).map((m) => `${m.author}/${m.kind}: ${m.text}`);
  assert.deepEqual(tail, ["owner/message: Без дизайна", "orchestrator/system: Продолжение обсуждения"]);
  assert.ok(s.events.some((e) => e.type === "orchestra.changed" && e.orchestra.id === o.id && e.orchestra.status === "running"));
  assert.ok(s.events.some((e) => e.type === "orchestra.message" && e.message.text === "Продолжение обсуждения"));
  await s.app.close();
});

test("команда: без токена — 401", async () => {
  const s = setup();
  const { url } = await withTeam(s);
  for (const [method, path] of [
    ["POST", url("team/approve")],
    ["POST", url("roles")],
    ["PATCH", url("roles/editor")],
    ["DELETE", url("roles/editor")],
  ] as const) {
    const res = await s.app.inject({ method, url: path, payload: {} });
    assert.equal(res.statusCode, 401, `${method} ${path}`);
  }
  await s.app.close();
});

// --- раунды чата через API на поддельном движке

const ROUND_ROLES: [string, string][] = [
  ["editor", "need"],
  ["backend", "build"],
];

/** Поддельный движок: команда, решения модератора и ответы ролей — по тексту задания. */
function roundsEngine(opts: { block?: boolean } = {}): EngineAdapter {
  const seen = { need: 0, build: 0 };
  return {
    name: "fake",
    async *run(job) {
      let file: string | null = null;
      let body: unknown = null;
      const next = /next-\d+\.json/.exec(job.prompt);
      const reply = /reply-\d+-([a-z0-9-]+)\.json/.exec(job.prompt);
      if (job.prompt.includes("собираешь команду")) {
        file = "team.json";
        body = {
          roles: ROUND_ROLES.map(([key, phase]) => ({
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
        };
      } else if (next) {
        file = next[0];
        const phase = job.prompt.includes("Часть чата: «что нужно»") ? "need" : "build";
        seen[phase] += 1;
        const role = phase === "need" ? "editor" : "backend";
        body = seen[phase] === 1 ? { speakers: [{ role, about: "по делу" }] } : { phase_done: { summary: `Итог ${phase}` } };
      } else if (reply) {
        file = reply[0];
        body =
          reply[1] === "editor"
            ? {
                text: "Нужна лента",
                decisions: ["Лента — главная"],
                questions: opts.block ? [{ to: "owner", text: "Какой бюджет?", blocking: true }] : [],
              }
            : { text: "Сделаю API", tasks: [{ to: "editor", text: "Проверить тексты" }] };
      }
      if (file && body && job.outDir) fs.writeFileSync(path.join(job.outDir, file), JSON.stringify(body));
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "fake-1" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

function setupRounds(opts: { block?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-orch-")));
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    engines: { claude: roundsEngine(opts) },
    plansDir: path.join(root, "plans"),
    afterClose: () => {
      db.close();
      // фоновые записи в root могут завершиться уже после закрытия → ENOTEMPTY; повторяем удаление
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: root, check: "true", review: false }), "2026-11-25 10:00").id;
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
  return { app, req, detail, until, create };
}

test("через API: цель → команда (автопилот) → что нужно → как сделать → итог сборки", async () => {
  const s = setupRounds();
  const o = await s.create({ goal: "Новостной портал", autopilot: true });
  const d = await s.until(o.id, (x) => x.orchestra.status === "summary", "итог");
  assert.equal(d.build.status, "summary");
  assert.match(d.build.summary, /^# Итог обсуждения/);
  assert.match(d.build.summary, /Лента — главная/);
  assert.match(d.build.summary, /Роль editor: Проверить тексты/);
  const sys = d.messages.filter((m) => m.kind === "system").map((m) => m.text);
  assert.ok(sys.some((t) => t.startsWith("Команда:")));
  assert.ok(sys.some((t) => t.startsWith("Заходят:")));
  assert.equal(sys[sys.length - 1], "Итог обсуждения готов.");
  assert.deepEqual(d.roles.map((r) => r.key), ["editor", "backend"]);
  // повторное чтение: состояние то же, новые раунды не запускаются
  const again = await s.detail(o.id);
  assert.equal(again.messages.length, d.messages.length);
  await s.app.close();
});

test("через API: без автопилота чат ждёт одобрения команды, после approve идёт до итога", async () => {
  const s = setupRounds();
  const o = await s.create({ goal: "Портал" });
  const waiting = await s.until(o.id, (x) => x.messages.some((m) => m.text.startsWith("Жду одобрения")), "ожидание одобрения");
  assert.equal(waiting.orchestra.status, "running");
  assert.ok(!waiting.messages.some((m) => m.text.startsWith("Заходят")));
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/team/approve`)).status, 200);
  const d = await s.until(o.id, (x) => x.orchestra.status === "summary", "итог");
  assert.equal(d.build.status, "summary");
  await s.app.close();
});

test("через API: блокирующий вопрос — пауза, ответ с reply_to — продолжение до итога", async () => {
  const s = setupRounds({ block: true });
  const o = await s.create({ goal: "Портал", autopilot: true });
  const paused = await s.until(o.id, (x) => x.orchestra.status === "paused", "пауза");
  assert.equal(paused.messages[paused.messages.length - 1]!.text, "Ждём ответа владельца");
  const q = paused.messages.find((m) => m.kind === "question")!;

  // reply_to на несуществующее сообщение — 400, пауза остаётся
  const bad = await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "100 тысяч", reply_to: 99999 });
  assert.equal(bad.status, 400);
  ApiErrorSchema.parse(bad.body);
  assert.equal((await s.detail(o.id)).orchestra.status, "paused");

  const ok = await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "100 тысяч", reply_to: q.id });
  assert.equal(ok.status, 201);
  assert.equal(OrchestraMessageSchema.parse(ok.body).reply_to, q.id);
  const d = await s.until(o.id, (x) => x.orchestra.status === "summary", "итог после ответа");
  assert.match(d.build.summary, /## Открытые вопросы\n— нет/);
  await s.app.close();
});

test("через API: пауза не снимается обычным сообщением, остановка закрывает чат", async () => {
  const s = setupRounds({ block: true });
  const o = await s.create({ goal: "Портал", autopilot: true });
  await s.until(o.id, (x) => x.orchestra.status === "paused", "пауза");
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "Подумаю" })).status, 201);
  assert.equal((await s.detail(o.id)).orchestra.status, "paused");
  const stopped = await s.req("POST", `/api/orchestras/${o.id}/stop`);
  assert.equal(stopped.status, 200);
  assert.equal(OrchestraSchema.parse(stopped.body).status, "stopped");
  assert.equal((await s.req("POST", `/api/orchestras/${o.id}/messages`, { text: "ещё" })).status, 409);
  await s.app.close();
});
