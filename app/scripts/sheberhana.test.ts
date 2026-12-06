import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { Fail, SECRET_PIPE_MAX, busyReasons, main, parseArgs, readSecret, readSecretTTY, writeSecretFileAtomic } from "./sheberhana.ts";
import type { Deps, RunnerInfo, SecretFs, SecretTTY, TaskInfo } from "./sheberhana.ts";

const PLIST = "/Users/u/Library/LaunchAgents/dev.sheberhana.service.plist";

type World = {
  platform?: NodeJS.Platform;
  files?: Record<string, string>;
  /** служба загружена в launchd */
  loaded?: boolean;
  /** сервис отвечает на /api/health */
  up?: boolean;
  version?: string;
  /** версия после перезапуска */
  nextVersion?: string;
  runners?: RunnerInfo[];
  tasks?: TaskInfo[];
  failOn?: string;
  nodeVersion?: string;
  /** сервис отвечает этой ошибкой на любой запрос с токеном */
  apiStatus?: number;
  /** поля адреса сайта для людей в ответе /api/health */
  siteUrl?: string | null;
  siteUrlPublic?: boolean;
  siteUrlHint?: string | null;
  /** ответ POST /api/owner-login; null — старый сервис без маршрута (404); "null-body" — JSON null с кодом 200 */
  ownerLogin?: unknown;
  /** ввод claude-token (stdin) */
  stdin?: string;
  /** режим песочницы в ответе /api/sandbox-mode */
  sandboxMode?: string;
  /** время изменения файлов, по пути */
  mtimes?: Record<string, Date>;
  /** removeFile бросает ошибку ФС с этим кодом */
  removeError?: string;
  /** вывод `<команда> --version`; null — команды нет (код 127); по умолчанию git и claude есть, других движков нет */
  tools?: Record<string, string | null>;
  /** вывод `claude auth status --json` */
  auth?: string;
};

const TOOLS: Record<string, string | null> = { git: "git version 2.39.5", claude: "2.1.0 (Claude Code)", codex: null, agy: null, qwen: null };

const NOW = new Date(2026, 11, 3, 12, 0, 0);
const TOKEN_PATH = "/Users/u/.sheberhana/claude-oauth-token";
const SECRET = "sk-ant-oat01-SECRETSECRET";
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

/** Код одноразовой ссылки входа в ответе подставного сервиса. */
const CODE = "Abc_123-xyz";

function fake(w: World = {}) {
  const calls: string[] = [];
  const probes: string[] = [];
  const out: string[] = [];
  const files: Record<string, string> = {
    "/Users/u/.sheberhana/token": "tok\n",
    "/repo/app/package.json": '{"version":"0.1.0"}',
    ...(w.files ?? {}),
  };
  const mtimes: Record<string, Date> = { ...(w.mtimes ?? {}) };
  let loaded = w.loaded ?? false;
  let up = w.up ?? loaded;
  let pid = loaded ? 100 : undefined;
  let version = w.version ?? "0.1.0";
  const restartTo = () => {
    loaded = true;
    up = true;
    pid = (pid ?? 100) + 1;
    version = w.nextVersion ?? version;
  };
  const deps: Deps = {
    platform: w.platform ?? "darwin",
    uid: 501,
    env: { PATH: "/usr/bin" },
    userHome: "/Users/u",
    appDir: "/repo/app",
    node: "/opt/node/bin/node",
    nodeVersion: w.nodeVersion ?? "24.3.0",
    healthTimeoutMs: 1000,
    async run(cmd, args, opts) {
      // проверка машины (doctor): версии и вход claude — не шаги установки
      if (args[0] === "--version" || (cmd === "claude" && args[0] === "auth")) {
        probes.push(`${cmd} ${args.join(" ")}`);
        if (args[0] === "auth") return { code: 0, stdout: w.auth ?? '{"loggedIn":true,"authMethod":"claude.ai"}' };
        const out = { ...TOOLS, ...w.tools }[cmd];
        return out === null || out === undefined ? { code: 127, stdout: "" } : { code: 0, stdout: `${out}\n` };
      }
      const line = `${cmd} ${args.join(" ")}${opts?.cwd ? ` @${opts.cwd}` : ""}`;
      if (!(cmd === "launchctl" && args[0] === "print")) calls.push(line);
      if (w.failOn && line.startsWith(w.failOn)) return { code: 1, stdout: "" };
      if (cmd === "launchctl") {
        if (args[0] === "print") {
          return loaded ? { code: 0, stdout: `state = ${up ? "running" : "waiting"}\n${pid ? `pid = ${pid}\n` : ""}` } : { code: 113, stdout: "" };
        }
        if (args[0] === "bootstrap") restartTo();
        if (args[0] === "kickstart") restartTo();
        if (args[0] === "bootout") {
          loaded = false;
          up = false;
          pid = undefined;
        }
      }
      return { code: 0, stdout: "" };
    },
    async fetch(url, init) {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.replace("http://127.0.0.1:4310", "")}`);
      if (!up) throw new Error("ECONNREFUSED");
      const authed = init?.headers?.authorization === "Bearer tok";
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (!authed) return { ok: false, status: 401, json: async () => ({}) };
      if (w.apiStatus) return { ok: false, status: w.apiStatus, json: async () => ({}) };
      if (url.endsWith("/api/owner-login")) {
        if (method !== "POST") return { ok: false, status: 404, json: async () => ({}) };
        if (w.ownerLogin === null) return { ok: false, status: 404, json: async () => ({}) };
        if (w.ownerLogin === "null-body") return json(null);
        return json(w.ownerLogin ?? { path: `/login/owner/${CODE}`, expires: "2026-12-03 10:01:00" });
      }
      if (url.endsWith("/api/health")) {
        return json({
          ok: true,
          version,
          ...(w.siteUrl !== undefined ? { site_url: w.siteUrl } : {}),
          ...(w.siteUrlPublic !== undefined ? { site_url_public: w.siteUrlPublic } : {}),
          ...(w.siteUrlHint !== undefined ? { site_url_hint: w.siteUrlHint } : {}),
        });
      }
      if (url.endsWith("/api/sandbox-mode")) return json({ mode: w.sandboxMode ?? "normal" });
      if (url.endsWith("/api/runners")) return json(w.runners ?? []);
      if (url.includes("/api/tasks")) return json(w.tasks ?? []);
      return { ok: false, status: 404, json: async () => ({}) };
    },
    readFile: (f) => files[f],
    fileMtime: (f) => (f in files ? (mtimes[f] ?? NOW) : undefined),
    writeSecretFile: (f, d) => {
      calls.push(`secret ${f}`);
      files[f] = d;
      mtimes[f] = NOW;
    },
    readSecretInput: async () => w.stdin ?? "",
    now: () => NOW,
    writeFile: (f, d) => {
      calls.push(`write ${f}`);
      files[f] = d;
    },
    removeFile: (f) => {
      calls.push(`rm ${f}`);
      if (w.removeError) throw Object.assign(new Error(`${w.removeError}: rm ${f}`), { code: w.removeError });
      delete files[f];
    },
    sleep: async () => {},
    log: (l) => out.push(l),
  };
  const steps = () => calls.filter((c) => !c.startsWith("GET ") && !c.startsWith("POST "));
  return { deps, calls, probes, steps, out: () => out.join("\n"), files };
}

// ---- аргументы ----

test("аргументы: команда, --force, -n, -f; без команды — help", () => {
  assert.deepEqual(parseArgs([]), { cmd: "help", force: false, follow: false, lines: 50 });
  assert.deepEqual(parseArgs(["update", "--force"]), { cmd: "update", force: true, follow: false, lines: 50 });
  assert.deepEqual(parseArgs(["logs", "-n", "10", "-f"]), { cmd: "logs", force: false, follow: true, lines: 10 });
  assert.deepEqual(parseArgs(["--help"]), { cmd: "help", force: false, follow: false, lines: 50 });
});

test("аргументы: неизвестная команда, ключ, лишний аргумент, плохое -n — ошибка и код 2", async () => {
  assert.ok("error" in parseArgs(["deploy"]));
  assert.ok("error" in parseArgs(["start", "--now"]));
  assert.ok("error" in parseArgs(["start", "stop"]));
  assert.ok("error" in parseArgs(["logs", "-n", "0"]));
  assert.ok("error" in parseArgs(["logs", "-n"]));
  const f = fake();
  assert.equal(await main(["deploy"], f.deps), 2);
  assert.match(f.out(), /неизвестная команда: deploy[\s\S]*sheberhana install/);
});

// ---- очередь ----

test("очередь: живые исполнители, work, review, done без merged — заняты; hold, new, влитые done и мёртвые — нет", () => {
  assert.deepEqual(busyReasons([], []), []);
  const reasons = busyReasons(
    [
      { project_id: 1, name: "auto-1", task_id: "SPR-1-A-X", alive: true },
      { project_id: 1, name: "auto-2", task_id: null, alive: false },
    ],
    [
      { id: "SPR-1-A-W", project_id: 1, status: "work" },
      { id: "SPR-1-A-R", project_id: 1, status: "review" },
      { id: "SPR-1-A-D", project_id: 1, status: "done" },
      { id: "SPR-1-A-M", project_id: 1, status: "done", merged: "2026-11-29 10:00" },
      { id: "SPR-1-A-H", project_id: 1, status: "hold" },
      { id: "SPR-1-A-N", project_id: 1, status: "new" },
    ],
  );
  assert.deepEqual(reasons, [
    "исполнитель auto-1 (проект 1) — SPR-1-A-X",
    "SPR-1-A-W — work",
    "SPR-1-A-R — review",
    "SPR-1-A-D — done, не влита",
  ]);
});

test("update при задаче в work отказывает, называет её и ничего не запускает", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" }, tasks: [{ id: "SPR-9-SERVER-BUSY", project_id: 1, status: "work" }] });
  assert.equal(await main(["update"], f.deps), 1);
  assert.match(f.out(), /SPR-9-SERVER-BUSY — work/);
  assert.match(f.out(), /--force/);
  assert.deepEqual(f.steps(), []);
  assert.ok(f.calls.includes("GET /api/tasks?status=work,review,done"));
});

test("restart при живом исполнителе отказывает; с --force перезапускает", async () => {
  const w: World = { loaded: true, files: { [PLIST]: "x" }, runners: [{ project_id: 2, name: "auto-1", task_id: null, alive: true }] };
  const f = fake(w);
  assert.equal(await main(["restart"], f.deps), 1);
  assert.match(f.out(), /исполнитель auto-1/);
  assert.deepEqual(f.steps(), []);
  const g = fake(w);
  assert.equal(await main(["restart", "--force"], g.deps), 0);
  assert.deepEqual(g.steps(), ["launchctl kickstart -k gui/501/dev.sheberhana.service"]);
});

test("проверка очереди без токена — отказ с подсказкой про --force", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x", "/Users/u/.sheberhana/token": "" } });
  assert.equal(await main(["restart"], f.deps), 1);
  assert.match(f.out(), /не удалось проверить очередь.*--force/);
});

test("все запросы к сервису идут с токеном, включая /api/health", async () => {
  const seen: Array<string | undefined> = [];
  const f = fake({ loaded: true, files: { [PLIST]: "x" } });
  const inner = f.deps.fetch;
  f.deps.fetch = (url, init) => {
    seen.push(init?.headers?.authorization);
    return inner(url, init);
  };
  assert.equal(await main(["status"], f.deps), 0);
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((h) => h === "Bearer tok"));
});

test("update: сервис ответил ошибкой (500) — очередь не пропускается, отказ с текстом ошибки", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" }, apiStatus: 500 });
  assert.equal(await main(["update"], f.deps), 1);
  assert.match(f.out(), /не удалось проверить очередь.*ответ 500.*--force/);
  assert.deepEqual(f.steps(), []);
});

test("update: токен не принят (401) — отказ, --force обходит", async () => {
  const w: World = { loaded: true, files: { [PLIST]: "x", "/Users/u/.sheberhana/token": "чужой\n" } };
  const f = fake(w);
  assert.equal(await main(["update"], f.deps), 1);
  assert.match(f.out(), /ответ 401/);
  assert.deepEqual(f.steps(), []);
  const g = fake(w);
  // --force пропускает очередь: перезапуск выполнен, а ожидание health честно сообщает про 401
  assert.equal(await main(["restart", "--force"], g.deps), 1);
  assert.deepEqual(g.steps(), ["launchctl kickstart -k gui/501/dev.sheberhana.service"]);
  assert.match(g.out(), /ответил ошибкой.*401/);
});

test("status: ответ 401 — не «не отвечает», а ошибка ответа", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x", "/Users/u/.sheberhana/token": "чужой\n" } });
  assert.equal(await main(["status"], f.deps), 1);
  assert.match(f.out(), /ответил ошибкой.*401/);
  assert.doesNotMatch(f.out(), /не отвечает/);
});

// ---- порядок шагов ----

test("update на пустой очереди: pull, ci, build, перезапуск, health, версия было → стало; база не трогается", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "" }, version: "0.1.0", nextVersion: "0.2.0" });
  // plist совпадает с тем, что запишется — служба перезапускается kickstart
  const first = fake();
  await main(["install"], first.deps);
  f.files[PLIST] = first.files[PLIST]!;
  assert.equal(await main(["update"], f.deps), 0);
  assert.deepEqual(f.steps(), [
    "git pull --ff-only @/repo",
    "npm ci @/repo/app",
    "npm run build @/repo/app",
    "launchctl kickstart -k gui/501/dev.sheberhana.service",
  ]);
  assert.match(f.out(), /версия: 0\.1\.0 → 0\.2\.0/);
  assert.ok(!f.calls.some((c) => c.includes("sheberhana.db")));
});

test("update: изменился plist — служба перезагружается bootout + bootstrap", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "старый" } });
  assert.equal(await main(["update"], f.deps), 0);
  assert.deepEqual(f.steps().slice(3), [
    `write ${PLIST}`,
    "launchctl bootout gui/501/dev.sheberhana.service",
    `launchctl bootstrap gui/501 ${PLIST}`,
  ]);
});

test("update: упал git pull — дальше не идём, служба не трогается", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" }, failOn: "git pull" });
  assert.equal(await main(["update"], f.deps), 1);
  assert.deepEqual(f.steps(), ["git pull --ff-only @/repo"]);
  assert.match(f.out(), /не удалось: git pull/);
});

test("update без установленной службы — просит install", async () => {
  const f = fake();
  assert.equal(await main(["update"], f.deps), 1);
  assert.match(f.out(), /sheberhana install/);
  assert.deepEqual(f.steps(), []);
});

test("install на чистой машине: ci, build, plist, bootstrap, health, открыть сайт", async () => {
  const f = fake();
  assert.equal(await main(["install"], f.deps), 0);
  assert.deepEqual(f.steps(), [
    "npm ci @/repo/app",
    "npm run build @/repo/app",
    `write ${PLIST}`,
    `launchctl bootstrap gui/501 ${PLIST}`,
    // сайт — со входом владельца: одноразовая ссылка после ответа сервиса
    `open http://127.0.0.1:4310/login/owner/${CODE}`,
  ]);
  assert.ok(f.calls.includes("GET /api/health"));
  assert.ok(f.calls.indexOf("POST /api/owner-login") > f.calls.indexOf("GET /api/health"));
  const plist = f.files[PLIST]!;
  assert.ok(plist.includes("<string>/opt/node/bin/node</string>"));
  assert.ok(plist.includes("<string>/repo/app/server/src/main.ts</string>"));
  assert.ok(plist.includes("<string>/Users/u/.sheberhana/server.log</string>"));
});

test("install повторно: plist тот же — не переписывается, служба перезапускается", async () => {
  const first = fake();
  await main(["install"], first.deps);
  const f = fake({ loaded: true, files: { [PLIST]: first.files[PLIST]! } });
  assert.equal(await main(["install"], f.deps), 0);
  assert.deepEqual(f.steps(), [
    "npm ci @/repo/app",
    "npm run build @/repo/app",
    "launchctl kickstart -k gui/501/dev.sheberhana.service",
    `open http://127.0.0.1:4310/login/owner/${CODE}`,
  ]);
});

test("install повторно при занятой очереди — отказ до npm ci", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" }, tasks: [{ id: "SPR-1-A-R", project_id: 1, status: "review" }] });
  assert.equal(await main(["install"], f.deps), 1);
  assert.deepEqual(f.steps(), []);
  assert.match(f.out(), /SPR-1-A-R — review/);
});

// ---- приложение из пакета npm (копия bin/bootstrap.js с отметкой PACKAGED) ----

const STAMPED = { "/repo/app/PACKAGED": '{"version":"0.2.0","build":"abc1234"}\n' };

test("install из пакета: только зависимости сервиса (сайт собран в пакете), служба на копию, подсказка про npx", async () => {
  const f = fake({ files: STAMPED });
  assert.equal(await main(["install"], f.deps), 0);
  assert.deepEqual(f.steps(), [
    "npm ci --omit=dev --no-audit --no-fund @/repo/app",
    `write ${PLIST}`,
    `launchctl bootstrap gui/501 ${PLIST}`,
    `open http://127.0.0.1:4310/login/owner/${CODE}`,
  ]);
  assert.ok(f.files[PLIST]!.includes("<string>/repo/app/server/src/main.ts</string>"));
  assert.match(f.out(), /npx sheberhana <команда>/);
});

test("install из репозитория — без подсказки про npx", async () => {
  const f = fake();
  assert.equal(await main(["install"], f.deps), 0);
  assert.doesNotMatch(f.out(), /npx sheberhana/);
});

test("update из пакета: очередь, затем npx sheberhana@latest install; git и сборки нет", async () => {
  const f = fake({ loaded: true, files: { ...STAMPED, [PLIST]: "x" } });
  assert.equal(await main(["update"], f.deps), 0);
  assert.deepEqual(f.steps(), ["npx --yes sheberhana@latest install"]);
  assert.ok(f.calls.some((c) => c.startsWith("GET /api/runners")));
  assert.match(f.out(), /npm i -g sheberhana@latest/);
});

test("update из пакета: занятая очередь — отказ без npx; --force доходит до install новой версии", async () => {
  const busy = { loaded: true, files: { ...STAMPED, [PLIST]: "x" }, tasks: [{ id: "SPR-1-A-W", project_id: 1, status: "work" as const }] };
  const f = fake(busy);
  assert.equal(await main(["update"], f.deps), 1);
  assert.deepEqual(f.steps(), []);
  assert.match(f.out(), /SPR-1-A-W — work/);
  const g = fake(busy);
  assert.equal(await main(["update", "--force"], g.deps), 0);
  assert.deepEqual(g.steps(), ["npx --yes sheberhana@latest install --force"]);
});

test("update из пакета: npx упал — код 1 с понятной ошибкой", async () => {
  const f = fake({ loaded: true, files: { ...STAMPED, [PLIST]: "x" }, failOn: "npx" });
  assert.equal(await main(["update"], f.deps), 1);
  assert.match(f.out(), /не удалось: npx --yes sheberhana@latest install/);
});

test("install: Node старше 24 — отказ", async () => {
  const f = fake({ nodeVersion: "22.11.0" });
  assert.equal(await main(["install"], f.deps), 1);
  assert.match(f.out(), /Node\.js 24/);
  assert.deepEqual(f.steps(), []);
});

test("install не на macOS: ставит и собирает, честно говорит про службу и печатает ручной запуск", async () => {
  const f = fake({ platform: "linux" });
  assert.equal(await main(["install"], f.deps), 0);
  assert.deepEqual(f.steps(), ["npm ci @/repo/app", "npm run build @/repo/app"]);
  assert.match(f.out(), /только для macOS[\s\S]*cd \/repo\/app\/server && NODE_USE_SYSTEM_CA=1 node src\/main\.ts/);
});

test("install: сервис не поднялся — ошибка с подсказкой про логи", async () => {
  const f = fake({ failOn: "launchctl bootstrap" });
  assert.equal(await main(["install"], f.deps), 1);
  assert.match(f.out(), /не удалось: launchctl bootstrap/);
});

// ---- start / stop / status / open / logs / uninstall ----

test("start: служба выгружена — bootstrap; уже работает — ничего не делает", async () => {
  const f = fake({ files: { [PLIST]: "x" } });
  assert.equal(await main(["start"], f.deps), 0);
  assert.deepEqual(f.steps(), [`launchctl bootstrap gui/501 ${PLIST}`]);
  const g = fake({ loaded: true, files: { [PLIST]: "x" } });
  assert.equal(await main(["start"], g.deps), 0);
  assert.deepEqual(g.steps(), []);
  assert.match(g.out(), /уже работает/);
});

test("start без установки — просит install", async () => {
  const f = fake();
  assert.equal(await main(["start"], f.deps), 1);
  assert.match(f.out(), /sheberhana install/);
});

test("stop: bootout; при занятой очереди — отказ; не запущена — сообщение", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" } });
  assert.equal(await main(["stop"], f.deps), 0);
  assert.deepEqual(f.steps(), ["launchctl bootout gui/501/dev.sheberhana.service"]);
  const g = fake({ loaded: true, files: { [PLIST]: "x" }, tasks: [{ id: "SPR-1-A-D", project_id: 1, status: "done" }] });
  assert.equal(await main(["stop"], g.deps), 1);
  assert.match(g.out(), /SPR-1-A-D — done, не влита/);
  const h = fake({ files: { [PLIST]: "x" } });
  assert.equal(await main(["stop"], h.deps), 0);
  assert.match(h.out(), /не запущена/);
});

test("status: служба, pid, версия, число живых исполнителей", async () => {
  const f = fake({
    loaded: true,
    files: { [PLIST]: "x" },
    version: "0.3.1",
    runners: [
      { project_id: 1, name: "a", task_id: null, alive: true },
      { project_id: 1, name: "b", task_id: null, alive: false },
    ],
  });
  assert.equal(await main(["status"], f.deps), 0);
  assert.match(f.out(), /работает, pid 100/);
  assert.match(f.out(), /версия 0\.3\.1/);
  assert.match(f.out(), /исполнителей: 1/);
});

test("status: служба не установлена и сервис не отвечает — код 1", async () => {
  const f = fake();
  assert.equal(await main(["status"], f.deps), 1);
  assert.match(f.out(), /не установлена/);
  assert.match(f.out(), /не отвечает/);
});

test("status: site_url_public=false с локальным адресом — предупреждение с адресом и подсказкой, код 0", async () => {
  const hint = "Задайте SHEBERHANA_SITE_URL с адресом tailnet, например https://<машина>.<tailnet>.ts.net.";
  const f = fake({
    loaded: true,
    files: { [PLIST]: "x" },
    siteUrl: "http://127.0.0.1:4310",
    siteUrlPublic: false,
    siteUrlHint: hint,
  });
  assert.equal(await main(["status"], f.deps), 0);
  assert.match(f.out(), /сайт для людей: http:\/\/127\.0\.0\.1:4310 \(предупреждение: недоступен\)/);
  assert.ok(f.out().includes(hint));
});

test("status: site_url_public=false без site_url — предупреждение «не задан» и подсказка (или без неё)", async () => {
  const hint = "Задайте SHEBERHANA_SITE_URL с адресом tailnet.";
  const f = fake({
    loaded: true,
    files: { [PLIST]: "x" },
    siteUrl: null,
    siteUrlPublic: false,
    siteUrlHint: hint,
  });
  assert.equal(await main(["status"], f.deps), 0);
  assert.match(f.out(), /сайт для людей: не задан \(предупреждение: недоступен\)/);
  assert.ok(f.out().includes(hint));

  const noHint = fake({
    loaded: true,
    files: { [PLIST]: "x" },
    siteUrl: null,
    siteUrlPublic: false,
    siteUrlHint: null,
  });
  assert.equal(await main(["status"], noHint.deps), 0);
  assert.match(noHint.out(), /сайт для людей: не задан \(предупреждение: недоступен\)/);
  assert.doesNotMatch(noHint.out(), /null|undefined/);
});

test("status: site_url_public=true — печатает адрес сайта без предупреждения", async () => {
  const f = fake({
    loaded: true,
    files: { [PLIST]: "x" },
    siteUrl: "https://mac.tail1234.ts.net",
    siteUrlPublic: true,
    siteUrlHint: null,
  });
  assert.equal(await main(["status"], f.deps), 0);
  assert.match(f.out(), /сайт для людей: https:\/\/mac\.tail1234\.ts\.net/);
  assert.doesNotMatch(f.out(), /предупреждение|недоступен/i);
});

test("status: старый /api/health без полей site_url — без строки про сайт и предупреждений", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" } });
  assert.equal(await main(["status"], f.deps), 0);
  assert.doesNotMatch(f.out(), /сайт для людей|предупреждение/i);
});

test("open: POST /api/owner-login с токеном и одноразовая ссылка в браузере; кода нет в выводе", async () => {
  const f = fake({ up: true });
  assert.equal(await main(["open"], f.deps), 0);
  assert.ok(f.calls.includes("POST /api/owner-login"), f.calls.join("\n"));
  assert.deepEqual(f.steps(), [`open http://127.0.0.1:4310/login/owner/${CODE}`]);
  assert.equal(f.out(), "сайт: http://127.0.0.1:4310 (вход по одноразовой ссылке)");
  assert.ok(!f.out().includes(CODE));
  const g = fake({ platform: "linux", up: true });
  await main(["open"], g.deps);
  assert.deepEqual(g.steps(), [`xdg-open http://127.0.0.1:4310/login/owner/${CODE}`]);
});

test("open: SHEBERHANA_PORT меняет адрес и сервиса, и ссылки", async () => {
  const f = fake({ up: true });
  f.deps.env.SHEBERHANA_PORT = "4400";
  assert.equal(await main(["open"], f.deps), 0);
  assert.ok(f.calls.includes("POST http://127.0.0.1:4400/api/owner-login"), f.calls.join("\n"));
  assert.deepEqual(f.steps(), [`open http://127.0.0.1:4400/login/owner/${CODE}`]);
});

test("open: браузер не открылся — полная ссылка печатается (код виден только здесь)", async () => {
  const f = fake({ up: true, failOn: "open " });
  assert.equal(await main(["open"], f.deps), 0);
  assert.match(f.out(), new RegExp(`откройте в браузере в течение минуты: http://127\\.0\\.0\\.1:4310/login/owner/${CODE}$`));
});

test("open: сервис не отвечает — как раньше открывается адрес сайта, с понятным сообщением", async () => {
  const f = fake({ up: false });
  assert.equal(await main(["open"], f.deps), 0);
  assert.ok(f.calls.includes("POST /api/owner-login"));
  assert.deepEqual(f.steps(), ["open http://127.0.0.1:4310"]);
  assert.match(f.out(), /сервис не отвечает на http:\/\/127\.0\.0\.1:4310 — запустите sheberhana start; сайт откроется без входа \(экран «Вход»\)/);
  assert.match(f.out(), /сайт: http:\/\/127\.0\.0\.1:4310$/);
  // и браузер не открылся — адрес без кода, как раньше
  const g = fake({ up: false, failOn: "open " });
  await main(["open"], g.deps);
  assert.match(g.out(), /откройте в браузере: http:\/\/127\.0\.0\.1:4310$/);
});

test("open: старый сервис (404), ошибка, нет токена или чужой путь в ответе — адрес сайта без входа", async () => {
  for (const [w, why] of [
    [{ up: true, ownerLogin: null }, /ссылку входа получить не удалось \(\/api\/owner-login: ответ 404\)/],
    [{ up: true, apiStatus: 500 }, /ответ 500/],
    [{ up: true, files: { "/Users/u/.sheberhana/token": "" } }, /нет токена/],
    [{ up: true, ownerLogin: { path: "https://evil.example/" } }, /сервис не выдал ссылку входа/],
    [{ up: true, ownerLogin: { path: "/login/owner/a b" } }, /сервис не выдал ссылку входа/],
    [{ up: true, ownerLogin: {} }, /сервис не выдал ссылку входа/],
    // ответ не объект — понятная причина, не TypeError
    [{ up: true, ownerLogin: "null-body" }, /сервис ответил без ссылки входа/],
    [{ up: true, ownerLogin: "/login/owner/abc" }, /сервис ответил без ссылки входа/],
    [{ up: true, ownerLogin: ["/login/owner/abc"] }, /сервис ответил без ссылки входа/],
  ] as [World, RegExp][]) {
    const f = fake(w);
    assert.equal(await main(["open"], f.deps), 0, JSON.stringify(w));
    assert.deepEqual(f.steps(), ["open http://127.0.0.1:4310"], JSON.stringify(w));
    assert.match(f.out(), why);
    assert.match(f.out(), /экран «Вход»/);
  }
});

test("logs: последние N строк; -f — tail -f; лога нет — ошибка", async () => {
  const log = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const f = fake({ files: { "/Users/u/.sheberhana/server.log": log } });
  assert.equal(await main(["logs", "-n", "3"], f.deps), 0);
  assert.equal(f.out(), "line 78\nline 79\nline 80");
  const g = fake();
  assert.equal(await main(["logs", "-f"], g.deps), 0);
  assert.deepEqual(g.steps(), ["tail -n 50 -f /Users/u/.sheberhana/server.log"]);
  const h = fake();
  assert.equal(await main(["logs"], h.deps), 1);
  assert.match(h.out(), /лога пока нет/);
});

test("uninstall: bootout и удаление plist; данные остаются; повторный вызов безопасен", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x" } });
  assert.equal(await main(["uninstall"], f.deps), 0);
  assert.deepEqual(f.steps(), ["launchctl bootout gui/501/dev.sheberhana.service", `rm ${PLIST}`]);
  assert.match(f.out(), /остаются в \/Users\/u\/\.sheberhana/);
  assert.ok(f.files["/Users/u/.sheberhana/token"] !== undefined);
  const g = fake();
  assert.equal(await main(["uninstall"], g.deps), 0);
  assert.deepEqual(g.steps(), []);
});

// права 0600 и атомарность настоящей записи — в тестах writeSecretFileAtomic ниже
test("claude-token: из трубы — в файл уходит токен без перевода строки, токена в выводе нет", async () => {
  const f = fake({ stdin: ` ${SECRET}\n` });
  assert.equal(await main(["claude-token"], f.deps), 0);
  assert.equal(f.files[TOKEN_PATH], SECRET);
  assert.match(f.out(), /токен сохранён: \/Users\/u\/\.sheberhana\/claude-oauth-token; действует около года — примерно до 2027-12-03/);
  assert.ok(!f.out().includes(SECRET));
  assert.ok(!f.out().includes("предупреждение"));
});

test("claude-token: пустой, многострочный и с пробелами ввод — отказ, файла нет, токена в тексте нет", async () => {
  for (const [stdin, re] of [
    ["  \n", /токен пустой/],
    [`${SECRET}\nвторая\n`, /несколько строк/],
    [`${SECRET} лишнее`, /пробелы/],
    [`${SECRET}\u0004`, /управляющие символы/],
    [`${SECRET}\u001b[A`, /управляющие символы/],
  ] as const) {
    const f = fake({ stdin });
    assert.equal(await main(["claude-token"], f.deps), 1);
    assert.match(f.out(), re);
    assert.ok(!f.out().includes(SECRET));
    assert.equal(f.files[TOKEN_PATH], undefined);
  }
});

test("claude-token: чужой префикс — предупреждение, но сохраняется; существующий файл заменяется", async () => {
  const f = fake({ stdin: "abc123\n", files: { [TOKEN_PATH]: "old" } });
  assert.equal(await main(["claude-token"], f.deps), 0);
  assert.match(f.out(), /не с sk-ant-oat/);
  assert.equal(f.files[TOKEN_PATH], "abc123");
});

test("claude-token --status: есть, нет, скоро истечёт (старше 335 дней)", async () => {
  const a = fake({ files: { [TOKEN_PATH]: SECRET }, mtimes: { [TOKEN_PATH]: daysAgo(10) } });
  assert.equal(await main(["claude-token", "--status"], a.deps), 0);
  assert.match(a.out(), /есть, положен 2026-11-23, истекает примерно 2027-11-23/);
  assert.ok(!a.out().includes("скоро истечёт"));
  assert.ok(!a.out().includes(SECRET));
  const b = fake();
  assert.equal(await main(["claude-token", "--status"], b.deps), 0);
  assert.match(b.out(), /токен Claude: нет/);
  const c = fake({ files: { [TOKEN_PATH]: SECRET }, mtimes: { [TOKEN_PATH]: daysAgo(336) } });
  await main(["claude-token", "--status"], c.deps);
  assert.match(c.out(), /скоро истечёт: выпустите новый/);
  // граница: ровно 335 дней — ещё без предупреждения
  const e = fake({ files: { [TOKEN_PATH]: SECRET }, mtimes: { [TOKEN_PATH]: daysAgo(335) } });
  await main(["claude-token", "--status"], e.deps);
  assert.ok(!e.out().includes("скоро истечёт"));
});

test("claude-token --remove: ошибка удаления (EACCES) — понятный отказ без стека", async () => {
  const f = fake({ up: true, removeError: "EACCES", files: { [TOKEN_PATH]: SECRET } });
  assert.equal(await main(["claude-token", "--remove"], f.deps), 1);
  assert.match(f.out(), /sheberhana: не удалось удалить .*claude-oauth-token \(EACCES\)/);
  assert.equal(f.files[TOKEN_PATH], SECRET);
});

test("status: строка про токен Claude", async () => {
  const f = fake({ loaded: true, files: { [PLIST]: "x", [TOKEN_PATH]: SECRET } });
  await main(["status"], f.deps);
  assert.match(f.out(), /токен Claude: есть, положен 2026-12-03/);
  const g = fake();
  await main(["status"], g.deps);
  assert.match(g.out(), /токен Claude: нет/);
});

test("claude-token --remove: при strict отказ; иначе удаляет; сервис не отвечает — удаляет с предупреждением", async () => {
  const s = fake({ up: true, sandboxMode: "strict", files: { [TOKEN_PATH]: SECRET } });
  assert.equal(await main(["claude-token", "--remove"], s.deps), 1);
  assert.match(s.out(), /сначала выключите строгий режим/);
  assert.equal(s.files[TOKEN_PATH], SECRET);
  const n = fake({ up: true, files: { [TOKEN_PATH]: SECRET } });
  assert.equal(await main(["claude-token", "--remove"], n.deps), 0);
  assert.equal(n.files[TOKEN_PATH], undefined);
  const d = fake({ files: { [TOKEN_PATH]: SECRET } });
  assert.equal(await main(["claude-token", "--remove"], d.deps), 0);
  assert.match(d.out(), /предупреждение: сервис не отвечает — режим песочницы не проверен/);
  assert.equal(d.files[TOKEN_PATH], undefined);
});

test("claude-token --remove: сервис ответил 401 или 500 — отказ, токен остаётся", async () => {
  for (const apiStatus of [401, 500]) {
    const f = fake({ up: true, apiStatus, files: { [TOKEN_PATH]: SECRET } });
    assert.equal(await main(["claude-token", "--remove"], f.deps), 1);
    assert.match(f.out(), new RegExp(`не удалось узнать режим песочницы .*ответ ${apiStatus}.*токен не удалён`));
    assert.equal(f.files[TOKEN_PATH], SECRET);
    assert.ok(!f.steps().some((s) => s.startsWith("rm ")));
  }
});

// ---- ввод с терминала (эмуляция TTY) ----

/** Подставной терминал: EventEmitter с raw-режимом; запоминает, вернули ли его из raw. */
function fakeTTY() {
  const em = new EventEmitter();
  const st = { raw: false, paused: true, rawCalls: [] as boolean[] };
  const tty: SecretTTY = {
    setRawMode: (on) => {
      st.raw = on;
      st.rawCalls.push(on);
    },
    setEncoding: () => {},
    resume: () => (st.paused = false),
    pause: () => (st.paused = true),
    on: (ev, fn) => em.on(ev, fn),
    off: (ev, fn) => em.off(ev, fn),
  };
  const written: string[] = [];
  return { tty, st, em, write: (s: string) => written.push(s), written };
}

test("ввод TTY: Enter — токен; эха нет; raw-режим снят и слушатели убраны", async () => {
  const t = fakeTTY();
  const p = readSecretTTY(t.tty, t.write, "Вставьте: ");
  assert.equal(t.st.raw, true);
  t.em.emit("data", SECRET.slice(0, 5));
  t.em.emit("data", `${SECRET.slice(5)}\r`);
  assert.equal(await p, SECRET);
  assert.equal(t.st.raw, false);
  assert.equal(t.st.paused, true);
  assert.ok(!t.written.join("").includes(SECRET));
  assert.equal(t.em.listenerCount("data") + t.em.listenerCount("end") + t.em.listenerCount("close") + t.em.listenerCount("error"), 0);
});

test("ввод TTY: стрелка (ESC [ A), Backspace, Tab, Ctrl-U — отказ, а не испорченный токен", async () => {
  for (const bad of ["\u001b[A", "\u001b", "\u007f", "\t", "\u0015"]) {
    const t = fakeTTY();
    const p = readSecretTTY(t.tty, t.write, "> ");
    t.em.emit("data", `${SECRET}${bad}rest\r`);
    await assert.rejects(p, (e: unknown) => e instanceof Fail && /управляющий символ/.test(e.message) && !e.message.includes(SECRET));
    assert.equal(t.st.raw, false);
    // хвост после отказа не перезапускает ввод
    t.em.emit("data", "\r");
  }
});

test("ввод TTY: Ctrl-D и Ctrl-C — отмена; закрытый ввод или ошибка до Enter — отказ, а не зависание", async () => {
  for (const ch of ["\u0004", "\u0003"]) {
    const t = fakeTTY();
    const p = readSecretTTY(t.tty, t.write, "> ");
    t.em.emit("data", `${SECRET}${ch}`);
    await assert.rejects(p, (e: unknown) => e instanceof Fail && /отменён/.test(e.message));
    assert.equal(t.st.raw, false);
  }
  for (const ev of ["end", "close", "error"] as const) {
    const t = fakeTTY();
    const p = readSecretTTY(t.tty, t.write, "> ");
    t.em.emit("data", SECRET);
    t.em.emit(ev, new Error("EIO"));
    await assert.rejects(p, (e: unknown) => e instanceof Fail && /ввод закрыт до Enter/.test(e.message) && !e.message.includes(SECRET));
    assert.equal(t.st.raw, false);
    assert.deepEqual(t.st.rawCalls, [true, false]);
  }
});

test("ввод TTY: setRawMode бросает — отказ Fail, слушатели сняты, поток на паузе", async () => {
  const t = fakeTTY();
  t.tty.setRawMode = (on) => {
    t.st.rawCalls.push(on);
    if (on) throw Object.assign(new Error("EIO"), { code: "EIO" });
  };
  await assert.rejects(readSecretTTY(t.tty, t.write, "> "), (e: unknown) => e instanceof Fail && /\(EIO\).*pbpaste/.test(e.message));
  assert.equal(t.st.paused, true);
  assert.equal(t.em.listenerCount("data") + t.em.listenerCount("end") + t.em.listenerCount("close") + t.em.listenerCount("error"), 0);
});

// ---- ввод из трубы: настоящий readSecret на потоке ----

test("readSecret из трубы: куски склеиваются, перевод строки отрезает claude-token; эха нет", async () => {
  const written: string[] = [];
  const got = await readSecret(Readable.from([Buffer.from(SECRET.slice(0, 7)), Buffer.from(`${SECRET.slice(7)}\n`)]), (s) => written.push(s), "> ");
  assert.equal(got, `${SECRET}\n`);
  assert.deepEqual(written, []);
  // весь путь команды: то, что вернул поток, уходит в файл без перевода строки
  const f = fake();
  f.deps.readSecretInput = (prompt) => readSecret(Readable.from([`${SECRET}\n`]), () => {}, prompt);
  assert.equal(await main(["claude-token"], f.deps), 0);
  assert.equal(f.files[TOKEN_PATH], SECRET);
  assert.ok(!f.out().includes(SECRET));
});

test("readSecret из трубы: пустой поток — пустая строка (claude-token откажет «токен пустой»)", async () => {
  assert.equal(await readSecret(Readable.from([]), () => {}, "> "), "");
  const f = fake();
  f.deps.readSecretInput = (prompt) => readSecret(Readable.from([]), () => {}, prompt);
  assert.equal(await main(["claude-token"], f.deps), 1);
  assert.match(f.out(), /токен пустой/);
});

test("readSecret из трубы: больше предела — Fail, без данных в тексте", async () => {
  const big = "x".repeat(SECRET_PIPE_MAX);
  await assert.rejects(
    readSecret(Readable.from([big, `${SECRET}`]), () => {}, "> "),
    (e: unknown) => e instanceof Fail && /это не токен/.test(e.message) && !e.message.includes(SECRET),
  );
  // ровно предел — ещё читается
  assert.equal((await readSecret(Readable.from([big]), () => {}, "> ")).length, SECRET_PIPE_MAX);
});

test("readSecret: терминал (isTTY) — ввод без эха через readSecretTTY", async () => {
  const t = fakeTTY();
  const stdin = Object.assign(t.tty, { isTTY: true, [Symbol.asyncIterator]: () => assert.fail("терминал не читается как труба") });
  const p = readSecret(stdin, t.write, "Вставьте: ");
  t.em.emit("data", `${SECRET}\r`);
  assert.equal(await p, SECRET);
  assert.equal(t.written[0], "Вставьте: ");
  assert.ok(!t.written.join("").includes(SECRET));
});

test("аргументы: --status и --remove только у claude-token", () => {
  assert.deepEqual(parseArgs(["claude-token", "--remove"]), { cmd: "claude-token", force: false, follow: false, lines: 50, tokenMode: "remove" });
  assert.ok("error" in parseArgs(["status", "--status"]));
});

test("writeSecretFileAtomic: настоящая запись — права 0600, замена файла, без временных файлов", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-secret-"));
  try {
    const file = path.join(dir, "sub", "claude-oauth-token");
    writeSecretFileAtomic(file, "first");
    assert.equal(fs.readFileSync(file, "utf8"), "first");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    writeSecretFileAtomic(file, "second");
    assert.equal(fs.readFileSync(file, "utf8"), "second");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["claude-oauth-token"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSecretFileAtomic: ошибка ФС — Fail с понятным текстом, без токена и без временного файла", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-secret-"));
  try {
    // на месте файла каталог: rename падает
    const file = path.join(dir, "claude-oauth-token");
    fs.mkdirSync(path.join(file, "inner"), { recursive: true });
    assert.throws(
      () => writeSecretFileAtomic(file, SECRET),
      (e: unknown) => e instanceof Fail && /не удалось сохранить токен/.test(e.message) && !e.message.includes(SECRET),
    );
    assert.deepEqual(fs.readdirSync(dir), ["claude-oauth-token"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSecretFileAtomic: папка только для чтения — Fail с EACCES, прежний токен цел, временных файлов нет", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-secret-"));
  const file = path.join(dir, "claude-oauth-token");
  try {
    writeSecretFileAtomic(file, "old");
    fs.chmodSync(dir, 0o500);
    assert.throws(
      () => writeSecretFileAtomic(file, SECRET),
      (e: unknown) => e instanceof Fail && /\(EACCES\)/.test(e.message) && !e.message.includes(SECRET),
    );
    assert.equal(fs.readFileSync(file, "utf8"), "old");
    assert.deepEqual(fs.readdirSync(dir), ["claude-oauth-token"]);
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSecretFileAtomic: старый временный файл с тем же pid не мешает записи и не трогается", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-secret-"));
  try {
    const file = path.join(dir, "claude-oauth-token");
    const stale = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(stale, "stale");
    writeSecretFileAtomic(file, "new");
    assert.equal(fs.readFileSync(file, "utf8"), "new");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["claude-oauth-token", path.basename(stale)].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSecretFileAtomic: очистка временного файла тоже упала — Fail называет оставшийся файл, без токена", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-secret-"));
  try {
    const file = path.join(dir, "claude-oauth-token");
    const errno = (code: string) => Object.assign(new Error(code), { code });
    const ops: SecretFs = {
      ...fs,
      renameSync: () => {
        throw errno("EXDEV");
      },
      rmSync: () => {
        throw errno("EPERM");
      },
    };
    assert.throws(
      () => writeSecretFileAtomic(file, SECRET, ops),
      (e: unknown) =>
        e instanceof Fail &&
        /\(EXDEV\)/.test(e.message) &&
        /временный файл .*claude-oauth-token\.\d+\.[0-9a-f]{12}\.tmp не удалён \(EPERM\) — удалите его руками/.test(e.message) &&
        !e.message.includes(SECRET),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- проверка машины ----

test("doctor: всё на месте — ✓ по каждому пункту, вход claude, код 0; ничего не ставит и не запускает", async () => {
  const f = fake({ tools: { codex: "codex-cli 0.98.0" } });
  assert.equal(await main(["doctor"], f.deps), 0);
  assert.match(f.out(), /✓ Node\.js 24\.3\.0/);
  assert.match(f.out(), /✓ git 2\.39\.5/);
  assert.match(f.out(), /✓ Claude Code 2\.1\.0, вход выполнен/);
  assert.match(f.out(), /✓ другие движки: Codex 0\.98\.0/);
  assert.match(f.out(), /всё на месте/);
  assert.deepEqual(f.steps(), []);
  assert.ok(f.probes.includes("claude auth status --json"));
});

test("doctor: нет git — ✗ с подсказкой и код 1; нет claude — ✗ с подсказкой, но код 0", async () => {
  const noGit = fake({ tools: { git: null } });
  assert.equal(await main(["doctor"], noGit.deps), 1);
  assert.match(noGit.out(), /✗ git не найден\n\s+поставьте git: xcode-select --install/);
  const noClaude = fake({ tools: { claude: null } });
  assert.equal(await main(["doctor"], noClaude.deps), 0);
  assert.match(noClaude.out(), /✗ Claude Code \(claude\) не найден\n\s+поставьте Claude Code: npm i -g @anthropic-ai\/claude-code/);
  // без claude вход не проверяется
  assert.ok(!noClaude.probes.some((p) => p.startsWith("claude auth")));
});

test("doctor: вход в claude не выполнен — ✗ с подсказкой; старый claude без auth status — «вход не проверен» без ✗", async () => {
  const out = fake({ auth: '{"loggedIn":false}' });
  assert.equal(await main(["doctor"], out.deps), 0);
  assert.match(out.out(), /✗ Claude Code 2\.1\.0, вход не выполнен\n\s+войдите в Claude Code: claude auth login/);
  const old = fake({ auth: "error: unknown command 'auth'" });
  assert.equal(await main(["doctor"], old.deps), 0);
  assert.match(old.out(), /✓ Claude Code 2\.1\.0, вход не проверен/);
});

test("doctor не выводит ничего из ответа claude auth status, кроме отметки входа", async () => {
  const f = fake({ auth: '{"loggedIn":true,"email":"person@example.com","orgName":"Org"}' });
  await main(["doctor"], f.deps);
  assert.doesNotMatch(f.out(), /person@example\.com|Org/);
});

test("install: нет git — отказ до npm ci с подсказкой; нет claude — ставит дальше, предупредив", async () => {
  const noGit = fake({ tools: { git: null } });
  assert.equal(await main(["install"], noGit.deps), 1);
  assert.deepEqual(noGit.steps(), []);
  assert.match(noGit.out(), /xcode-select --install[\s\S]*установка остановлена/);
  const noClaude = fake({ tools: { claude: null } });
  assert.equal(await main(["install"], noClaude.deps), 0);
  assert.equal(noClaude.steps()[0], "npm ci @/repo/app");
  assert.match(noClaude.out(), /✗ Claude Code \(claude\) не найден/);
});

test("help печатает все подкоманды", async () => {
  const f = fake();
  assert.equal(await main([], f.deps), 0);
  for (const c of ["install", "update", "start", "stop", "restart", "status", "open", "logs", "uninstall", "claude-token", "doctor"]) {
    assert.match(f.out(), new RegExp(`sheberhana ${c}`));
  }
});
