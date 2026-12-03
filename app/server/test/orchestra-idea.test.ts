import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, IdeaToOrchestraSchema, CreateOrchestraSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getOrchestra, insertOrchestra, insertOrchestraMessage, latestOrchestraBuild, listOrchestraMessages, listOrchestraRoles, updateOrchestra, updateOrchestraBuild } from "../src/db/orchestra.ts";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { readTeam, teamShapeError } from "../src/orchestra/team.ts";
import { teamPrompt, nextPrompt } from "../src/orchestra/prompt.ts";
import { createOrchestraRunner, ideaSummaryText } from "../src/orchestra/rounds.ts";
import { launchSwarm } from "../src/orchestra/handoff.ts";
import { orchestraStage } from "../src/orchestra/stage.ts";
import { rebuildOrchestra } from "../src/orchestra/rebuild.ts";
import type { EngineAdapter } from "../src/engines/types.ts";

const AT = "2026-11-27 10:00:00";
const summary = "## Суть\nЕда рядом\n## За\nСпрос\n## Против\nРиски\n## Идеи\nБерём — интервью, чтобы проверить спрос\n## Открытые вопросы\nКто платит?\n## Вывод\nСначала проверить спрос интервью";
const team = { roles: ["analyst", "ideas", "skeptic", "cook", "buyer"].map((key) => ({
  key, title: key, rights: "worker", phase: "need", instruction: `Оцени идею: ${key}`,
  from_role: null, model: { engine: "claude", id: "claude-sonnet-5-5" }, knowledge: [], why: key,
})) };

test("схемы идеи: совместимые умолчания и обрезка цели передачи", () => {
  assert.equal(CreateOrchestraSchema.parse({ goal: "x" }).kind, "build");
  assert.equal(CreateOrchestraSchema.parse({ goal: "x", kind: "idea" }).kind, "idea");
  assert.deepEqual(IdeaToOrchestraSchema.parse({ goal: "  Другая цель  " }), { goal: "Другая цель" });
  assert.deepEqual(IdeaToOrchestraSchema.parse({}), {});
  for (const goal of [" ", "x".repeat(2001)]) assert.equal(IdeaToOrchestraSchema.safeParse({ goal }).success, false);
});

test("команда идеи: обязательные роли, только need/worker, промпты мозгового штурма", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-idea-team-"));
  const db = openDb(":memory:");
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, "team.json");
  fs.writeFileSync(file, JSON.stringify(team));
  assert.ok("team" in await readTeam(file, "idea"));
  assert.ok("error" in await readTeam(file));
  assert.equal(teamShapeError([{ phase: "need", rights: "worker" }], "idea"), null);
  for (const phase of ["build", "curate", "review"] as const) {
    assert.ok(teamShapeError([{ phase: "need" }, { phase }], "idea"));
  }
  assert.ok(teamShapeError([], "idea"));
  assert.ok(teamShapeError([{ phase: "need", rights: "lead" }], "idea"));
  for (const roles of [team.roles.slice(1), [...team.roles, team.roles[0]], team.roles.map((r) => ({ ...r, phase: "build" }))]) {
    fs.writeFileSync(file, JSON.stringify({ roles }));
    assert.ok("error" in await readTeam(file, "idea"));
  }
  const prompt = teamPrompt(db, { kind: "idea", goal: "Еда", project: { path: dir }, dir, kb: null, engines: ["claude"] });
  for (const key of ["analyst", "ideas", "skeptic"]) assert.ok(prompt.includes(key));
  assert.ok(!prompt.includes("Нужна минимум одна роль need и одна build"));
  const next = nextPrompt({ kind: "idea", goal: "Еда", round: 1, phase: "need", chatFile: "chat.md", nextFile: "next.json", dir, project: { path: dir }, roles: [], maxRounds: 12 });
  assert.match(next, /ведущий мозгового штурма/);
  assert.match(next, /## Вывод/);
});

test("API идеи: фильтр, передача, события, ограничения и цель по умолчанию", async (t) => {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const changed: number[] = [];
  bus.on((e) => { if (e.type === "orchestra.changed") changed.push(e.orchestra.id); });
  const app = buildApp({ db, bus, token: "t", version: "test" });
  t.after(async () => { await app.close(); db.close(); });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "idea", path: "/tmp/idea" }), "2026-11-27 10:00").id;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => app.inject({ method, url, headers: { authorization: "Bearer t" }, ...(payload ? { payload } : {}) });
  const made = await req("POST", `/api/projects/${pid}/orchestras`, { goal: "Еда", kind: "idea" });
  assert.equal(made.statusCode, 201);
  const idea = made.json();
  assert.equal(idea.kind, "idea");
  const build = latestOrchestraBuild(db, idea.id)!;
  assert.equal(orchestraStage(db, idea, build, []), "team");
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/roles`, { ...team.roles[0], phase: "build" })).statusCode, 400);
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/roles`, { ...team.roles[0], rights: "lead" })).statusCode, 400);
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/roles`, team.roles[0])).statusCode, 201);
  assert.equal((await req("PATCH", `/api/orchestras/${idea.id}/roles/analyst`, { phase: "build" })).statusCode, 400);
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/team/approve`, {})).statusCode, 200);
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/to-orchestra`, {})).statusCode, 409);
  for (const route of ["swarm", "result"]) {
    const res = await req("POST", `/api/orchestras/${idea.id}/${route}`, {});
    assert.equal(res.statusCode, 409);
    assert.match(res.body, /чат.*идеи/);
  }
  updateOrchestra(db, idea.id, { status: "summary", updated: AT });
  updateOrchestraBuild(db, build.id, { status: "summary", summary, updated: AT });
  changed.length = 0;
  const transferred = await req("POST", `/api/orchestras/${idea.id}/to-orchestra`, { goal: "  Новая цель  " });
  assert.equal(transferred.statusCode, 201, transferred.body);
  const target = transferred.json();
  assert.equal(target.kind, "build");
  assert.equal(target.source_id, idea.id);
  assert.equal(target.goal, "Новая цель");
  assert.deepEqual(changed, [idea.id, target.id]);
  const first = listOrchestraMessages(db, latestOrchestraBuild(db, target.id)!.id)[0]!;
  assert.equal(first.kind, "system");
  assert.equal(first.text, `Из чата идеи №${idea.id}:\n\n${summary}`);
  const source = getOrchestra(db, idea.id)!;
  assert.equal(source.status, "done");
  assert.equal(source.report, `Передано в оркестр №${target.id}`);
  assert.equal(orchestraStage(db, source, build, []), "summary");
  assert.throws(() => launchSwarm({ db, bus, board: {} as never, swarm: {} as never }, source), /идеи/);
  assert.equal((await req("POST", `/api/orchestras/${idea.id}/to-orchestra`, {})).statusCode, 409);
  updateOrchestra(db, target.id, { status: "summary", updated: AT });
  assert.equal((await req("POST", `/api/orchestras/${target.id}/to-orchestra`, {})).statusCode, 409);
  for (const kind of ["idea", "build"]) {
    const rows = (await req("GET", `/api/projects/${pid}/orchestras?kind=${kind}`)).json();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, kind);
    assert.equal(rows[0].source_id, kind === "build" ? idea.id : null);
  }
  assert.equal((await req("GET", `/api/projects/${pid}/orchestras`)).json().length, 2);
  assert.equal((await req("GET", `/api/projects/${pid}/orchestras?kind=bad`)).statusCode, 400);
  const second = insertOrchestra(db, { project_id: pid, goal: "Исходная цель", kind: "idea", created: AT });
  updateOrchestra(db, second.orchestra.id, { status: "summary", updated: AT });
  assert.equal((await req("POST", `/api/orchestras/${second.orchestra.id}/to-orchestra`, {})).json().goal, "Исходная цель");
});

test("итог по лимиту: шесть разделов, решения и только неотвеченные вопросы", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "limit", path: "/tmp/limit" }), "2026-11-27 10:00").id;
  const { build } = insertOrchestra(db, { project_id: pid, goal: "Еда", kind: "idea", created: AT });
  const add = (author: string, kind: "question" | "decision" | "message", text: string, reply_to?: number) => insertOrchestraMessage(db, {
    build_id: build.id, author, kind, text, created: AT, ...(reply_to === undefined ? {} : { reply_to }),
  });
  const q = add("analyst", "question", "Город?");
  add("owner", "message", "Алматы", q.id);
  add("skeptic", "question", "Кто платит?");
  add("ideas", "decision", "Проверить спрос");
  const result = ideaSummaryText("Еда", listOrchestraMessages(db, build.id), "Достигнут потолок раундов (1)");
  for (const section of ["Суть", "За", "Против", "Идеи", "Открытые вопросы", "Вывод"]) assert.ok(result.includes(`## ${section}`));
  assert.match(result, /Проверить спрос/);
  assert.match(result, /Кто платит/);
  assert.ok(!result.includes("Город?"));
  assert.match(result, /Достигнут потолок/);
  db.close();
});

test("идея: команда → все пять ролей → взаимный ответ → итог без build/onSummary; обе пересборки", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-idea-rounds-")));
  const db = openDb(":memory:");
  const bus = new EventBus();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "idea", path: dir }), "2026-11-27 10:00").id;
  const { orchestra, build } = insertOrchestra(db, { project_id: pid, goal: "Еда", kind: "idea", autopilot: true, created: AT });
  let onSummary = 0;
  let moderators = 0;
  const spoken: string[] = [];
  const engine: EngineAdapter = { name: "fake", async *run(job) {
    let file: string;
    let body: unknown;
    const next = /next-\d+\.json/.exec(job.prompt);
    const reply = /reply-\d+-([a-z0-9-]+)\.json/.exec(job.prompt);
    if (job.prompt.includes("собираешь команду")) { file = "team.json"; body = team; }
    else if (next) {
      file = next[0]; moderators++;
      assert.match(job.prompt, /мозгового штурма/);
      assert.equal(new Set(spoken).size, 5);
      body = moderators === 1 ? { speakers: [{ role: "skeptic", about: "Ответь аналитику" }] } : { phase_done: { summary } };
    } else {
      assert.ok(reply); file = reply[0]; spoken.push(reply[1]!);
      body = { text: `Ответ ${reply[1]}`, decisions: ["Проверить спрос"] };
    }
    fs.writeFileSync(path.join(job.outDir!, file), JSON.stringify(body));
    yield { type: "end", exit_code: 0 };
  } };
  const runner = createOrchestraRunner({ db, bus, engines: { claude: engine }, plansDir: dir, onSummary: () => { onSummary++; } });
  t.after(async () => { await runner.stopAll(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  runner.start(orchestra.id);
  await runner.idle();
  assert.equal(getOrchestra(db, orchestra.id)!.status, "summary");
  assert.equal(onSummary, 0);
  assert.equal(spoken.length, 6);
  assert.equal(listOrchestraRoles(db, build.id).length, 5);
  const messages = listOrchestraMessages(db, build.id);
  assert.ok(!messages.some((m) => m.text.startsWith("Заходят:")));
  assert.equal(messages.filter((m) => m.kind === "message" && m.round === 1).length, 3);
  assert.equal(messages.filter((m) => m.kind === "message" && m.round === 2).length, 2);
  assert.ok(latestOrchestraBuild(db, orchestra.id)!.summary.startsWith(summary));
  assert.match(latestOrchestraBuild(db, orchestra.id)!.summary, /## Решения чата[\s\S]*Проверить спрос/);
  for (const mode of ["continue", "fresh"] as const) {
    const rebuilt = rebuildOrchestra({ db, bus }, getOrchestra(db, orchestra.id)!, { mode, text: "Уточнение" });
    assert.equal(rebuilt.orchestra.kind, "idea");
    assert.equal(orchestraStage(db, rebuilt.orchestra, rebuilt.build, listOrchestraMessages(db, rebuilt.build.id)), "need");
    runner.kick(orchestra.id);
    await runner.idle();
    assert.equal(getOrchestra(db, orchestra.id)!.status, "summary");
    assert.equal(onSummary, 0);
  }
});

test("итог идеи с решениями не пишет «Оценка не завершена» и называет роли без оценки", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "partial", path: "/tmp/partial" }), "2026-11-27 10:00").id;
  const { build } = insertOrchestra(db, { project_id: pid, goal: "Еда", kind: "idea", created: AT });
  const add = (author: string, kind: "decision" | "message", text: string) =>
    insertOrchestraMessage(db, { build_id: build.id, author, kind, text, created: AT });
  add("analyst", "message", "Спрос есть");
  add("analyst", "decision", "Проверить спрос на 10 клиентах");
  const roles = [
    { key: "analyst", title: "Аналитик", phase: "need" as const },
    { key: "skeptic", title: "Скептик", phase: "need" as const },
  ];
  const result = ideaSummaryText("Еда", listOrchestraMessages(db, build.id), null, roles);
  assert.ok(!result.includes("Оценка не завершена"));
  assert.match(result, /Проверить спрос на 10 клиентах/);
  assert.match(result, /Нет оценок от: Скептик\./);
  assert.ok(!result.includes("Нет оценок от: Аналитик"));

  assert.match(ideaSummaryText("Еда", [], null, roles), /Оценка не завершена/);
  db.close();
});
