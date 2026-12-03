/**
 * Демо-экземпляр Sheberhana для снимка живого демо (GitHub Pages).
 *
 * Поднимает сервис на выдуманном проекте во временной папке (своя база, свой токен, демо-движок — ничего не тратит),
 * наполняет его задачами, запусками, чатом и базой знаний и записывает каждый GET-ответ API, который запросил сайт.
 * Порядок: `node app/scripts/demo/serve.ts` → открыть адрес из вывода и пройти по страницам сайта →
 * `curl -H "Authorization: Bearer demo-token" http://127.0.0.1:4399/__demo/save` пишет app/web/src/demo/snapshot.json.
 * Настоящая папка ~/.sheberhana и служба на 4310 не трогаются.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../../server/src/api/app.ts";
import { openDb } from "../../server/src/db/index.ts";
import { gitOk } from "../../server/src/git/exec.ts";
import { createDemoEngine } from "./engine.ts";
import { CHAT, DECISIONS, KB_PAGES, PROJECT, REPO_FILES, ROADMAP, TASKS } from "./data.ts";

const PORT = Number(process.env.DEMO_PORT ?? 4399);
const TOKEN = "demo-token";
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SNAPSHOT = path.join(APP_DIR, "web", "src", "demo", "snapshot.json");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-demo-")));
const repo = path.join(root, "tasknest");
const home = path.join(root, "home");
fs.mkdirSync(home, { recursive: true });

// ---------- репозиторий выдуманного проекта

fs.mkdirSync(repo);
const g = (...args: string[]) => gitOk(repo, args);
await g("init", "-q", "-b", "main", ".");
await g("config", "user.email", "demo@sheberhana.invalid");
await g("config", "user.name", "demo");
await g("config", "commit.gpgsign", "false");
for (const [file, text] of Object.entries(REPO_FILES)) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
}
await g("add", "-A");
await g("commit", "-qm", "TaskNest: каркас сервера и сайта");

// ---------- сервис

const slowTasks = new Set(TASKS.filter((t) => t.live).map((t) => t.id));
const engine = createDemoEngine({
  stepMs: 250,
  chatReply: (prompt) => CHAT.find((c) => prompt.includes(c.ask.slice(0, 40)))?.answer ?? CHAT[0]!.answer,
  patch: (id) => {
    const t = TASKS.find((x) => x.id === id);
    return t ? { file: t.scope[0]!, text: `\n// ${t.title}\n` } : undefined;
  },
  question: (id) => TASKS.find((x) => x.id === id)?.question,
});
// задача «в работе» на снимке: исполнитель на ней не заканчивает
const live = {
  ...engine,
  async *run(job: Parameters<typeof engine.run>[0]) {
    if (job.taskId && slowTasks.has(job.taskId) && job.role === "worker") {
      yield { type: "step" as const, tool: "Read", text: "src/sync.ts" };
      yield { type: "step" as const, tool: "Edit", text: "src/sync.ts" };
      yield { type: "text" as const, text: "Делаю рассылку изменений между вкладками через BroadcastChannel." };
      yield { type: "step" as const, tool: "Bash", text: "npm test -- sync" };
      await new Promise((r) => setTimeout(r, 24 * 3600_000));
      return;
    }
    yield* engine.run(job);
  },
};

const db = openDb(path.join(home, "sheberhana.db"));
const app = buildApp({
  db,
  token: TOKEN,
  version: "0.2.0",
  engines: { claude: live },
  pollMs: 200,
  logsDir: path.join(home, "logs"),
  plansDir: path.join(home, "plans"),
  filesDir: path.join(home, "files"),
  webDist: path.join(APP_DIR, "web", "dist"),
  afterClose: () => db.close(),
});

// ---------- запись ответов для снимка

interface Recorded {
  status: number;
  type: string;
  body: string;
}
const recorded = new Map<string, Recorded>();
app.addHook("onSend", async (req, reply, payload) => {
  if (req.method === "GET" && req.url.startsWith("/api/") && !req.url.startsWith("/api/events")) {
    const body = typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : null;
    if (body !== null) recorded.set(req.url, { status: reply.statusCode, type: String(reply.getHeader("content-type") ?? ""), body });
  }
  return payload;
});

/** Пути временной папки и домашней папки машины в снимок не попадают. */
function scrub(s: string): string {
  return s
    .replaceAll(repo, "/home/demo/tasknest")
    .replaceAll(home, "/home/demo/.sheberhana")
    .replaceAll(root, "/home/demo")
    .replaceAll(os.homedir(), "/home/demo")
    .replaceAll(TOKEN, "***");
}

app.get("/__demo/save", async () => {
  const out: Record<string, Recorded> = {};
  for (const [url, r] of [...recorded.entries()].sort(([a], [b]) => a.localeCompare(b))) out[url] = { ...r, body: scrub(r.body) };
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  fs.writeFileSync(SNAPSHOT, JSON.stringify(out) + "\n");
  return { saved: Object.keys(out).length, file: path.relative(APP_DIR, SNAPSHOT) };
});

await app.listen({ host: "127.0.0.1", port: PORT });

// ---------- наполнение через API

async function api(method: string, url: string, body?: unknown): Promise<any> {
  const res = await app.inject({
    method: method as "GET",
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let parsed: unknown = res.body;
  try {
    parsed = res.json();
  } catch {
    /* не JSON */
  }
  if (res.statusCode >= 300) console.warn(`! ${method} ${url}: ${res.statusCode} ${JSON.stringify(parsed).slice(0, 300)}`);
  return parsed;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const project = await api("POST", "/api/projects", { ...PROJECT, path: repo, main_branch: "main", review: true, auto_merge: true });
const pid: number = project.id;
const P = `/api/projects/${pid}`;

const agentIds: Record<string, number> = {};
for (const a of [
  { name: "lead", role: "lead", engine: "claude", model: "claude-opus-5-5" },
  { name: "astra", role: "worker", engine: "claude", model: "claude-sonnet-5-5" },
  { name: "bolat", role: "worker", engine: "claude", model: "claude-sonnet-5-5" },
  { name: "review", role: "reviewer", engine: "claude", model: "claude-haiku-5-5" },
]) {
  const created = await api("POST", "/api/agents", a);
  agentIds[a.name] = created.id;
}

const taskFile = (t: (typeof TASKS)[number]) =>
  [
    "## Цель",
    t.goal,
    "",
    "## Что сделать",
    ...t.todo.map((x) => `- [ ] ${x}`),
    "",
    "## Критерии готовности",
    ...t.done.map((x) => `- [ ] ${x}`),
    "",
    "## Итог",
    "<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->",
    "",
  ].join("\n");

const now = TASKS.filter((t) => !t.later);
for (const t of now) {
  await api("POST", `${P}/tasks`, {
    id: t.id,
    title: t.title,
    priority: t.priority,
    scope: t.scope,
    complexity: t.complexity,
    estimate_min: t.estimate,
    body: taskFile(t),
    ...(t.depends ? { depends_on: t.depends } : {}),
  });
}
for (const name of ["astra", "bolat", "review"]) await api("POST", `${P}/runners/agent`, { agent_id: agentIds[name] });

// ждём, пока задачи без «живой» дойдут до конца
for (let i = 0; i < 600; i++) {
  const list: Array<{ id: string; status: string; merged?: boolean }> = await api("GET", `${P}/tasks`);
  const pending = list.filter((t) => !slowTasks.has(t.id) && !(t.status === "hold" || (t.status === "done" && t.merged)));
  if (pending.length === 0) break;
  await sleep(500);
}

// задачи «на потом» — после того, как исполнители разошлись
for (const t of TASKS.filter((x) => x.later)) {
  await api("POST", `${P}/tasks`, {
    id: t.id,
    title: t.title,
    priority: t.priority,
    scope: t.scope,
    complexity: t.complexity,
    ...(t.estimate ? { estimate_min: t.estimate } : {}),
    ...(t.depends ? { depends_on: t.depends } : {}),
    body: taskFile(t),
  });
}

for (const page of KB_PAGES) await api("POST", `${P}/kb/pages`, page);
for (const d of DECISIONS) await api("POST", `${P}/decisions`, d);
await api("POST", `${P}/roadmap/import`, { markdown: ROADMAP });

const chat = await api("POST", `${P}/chats`, { title: "Поиск: быстрее и с подсветкой" });
for (const c of CHAT) {
  await api("POST", `${P}/chats/${chat.id}/messages`, { text: c.ask });
  for (let i = 0; i < 60; i++) {
    const page = await api("GET", `${P}/chats/${chat.id}/messages`);
    const items: Array<{ author: string }> = page.items ?? page;
    if (items.filter((m) => m.author !== "owner").length >= CHAT.indexOf(c) + 1) break;
    await sleep(300);
  }
}

console.log(`\nДемо готово: http://127.0.0.1:${PORT}/  (кука: document.cookie = "sheberhana_token=${TOKEN}; path=/")`);
console.log(`Снимок: curl -s -H "Authorization: Bearer ${TOKEN}" http://127.0.0.1:${PORT}/__demo/save`);
console.log(`Временная папка: ${root}`);

const stop = async () => {
  // исполнитель «живой» задачи не заканчивает — ждать его не нужно
  setTimeout(() => {
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  }, 1500).unref();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
