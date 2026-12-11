// Проверка пакета npm до публикации. Запуск из app/: node scripts/pack-smoke.ts [--no-build].
// 1) pack() собирает архив; 2) архив проверяется по списку путей и манифесту; 3) на чистой папке
// `npx --package <архив> -- sheberhana doctor` проходит проверку машины и создаёт копию приложения в своей папке данных;
// 4) в копии ставятся зависимости сервиса (как prepare() для пакета, без сборки сайта), сервис поднимается на свободном
// порту, отвечает на /api/health и отдаёт собранный сайт; 5) процесс останавливается, временная папка удаляется.
// Службу владельца сценарий не трогает: своя SHEBERHANA_HOME во временной папке, свой порт, `install` и `npm publish`
// не вызываются; plist и ~/.sheberhana сверяются до и после.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK, STAMP, copyDir, dataHome, readStamp } from "../bin/bootstrap.js";
import { plistPath } from "./launchd.ts";
import { pack } from "./pack.ts";

/** Ошибка сценария с понятным текстом (без стека). */
export class SmokeFail extends Error {}

/** Порт службы владельца: сценарий его не занимает. */
export const OWNER_PORT = 4310;

/** Что обязано быть в архиве (пути внутри архива начинаются с `package/`). */
export const REQUIRED = [
  "package/package.json",
  "package/bin/sheberhana",
  "package/bin/bootstrap.js",
  "package/scripts/sheberhana.ts",
  "package/server/package.json",
  "package/server/src/main.ts",
  "package/shared/package.json",
  "package/web/dist/index.html",
  `package/${STAMP}`,
  `package/${LOCK}`,
] as const;

/** Чего в архиве быть не должно: причина или undefined. */
export function forbidden(file: string): string | undefined {
  const parts = file.split("/");
  if (/\.test\.tsx?$/.test(parts.at(-1) ?? "")) return "тест";
  if (parts.includes("node_modules")) return "node_modules";
  if (file === "package/web/src" || file.startsWith("package/web/src/")) return "исходники сайта";
  return undefined;
}

/**
 * Проверка архива: список путей (`tar -tzf`) и манифест (`package/package.json`) → список проблем; пустой — архив годен.
 * `version` — версия из app/package.json.
 */
export function checkArchive(files: readonly string[], manifest: unknown, version: string): string[] {
  const problems: string[] = [];
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    problems.push("package.json: не объект");
  } else {
    const m = manifest as Record<string, unknown>;
    if (m.name !== "sheberhana") problems.push(`package.json: name = ${JSON.stringify(m.name)}, нужно "sheberhana"`);
    if ("private" in m) problems.push("package.json: есть поле private — npm publish откажет");
    if (m.version !== version) problems.push(`package.json: version = ${JSON.stringify(m.version)}, в app/package.json — "${version}"`);
    const bin = m.bin as Record<string, unknown> | undefined;
    const cmd = bin !== null && typeof bin === "object" ? bin.sheberhana : undefined;
    if (typeof cmd !== "string" || cmd === "") problems.push("package.json: нет bin.sheberhana");
    else if (!files.includes(path.posix.join("package", cmd))) problems.push(`package.json: bin.sheberhana → ${cmd}, такого файла в архиве нет`);
    if (!Array.isArray(m.files) || m.files.length === 0) problems.push("package.json: нет списка files");
  }
  const have = new Set(files);
  for (const f of REQUIRED) if (!have.has(f)) problems.push(`в архиве нет ${f}`);
  const bad = files.flatMap((f) => (forbidden(f) ? [`${f} (${forbidden(f)})`] : []));
  if (bad.length > 0) problems.push(`в архиве лишнее: ${bad.slice(0, 5).join(", ")}${bad.length > 5 ? ` и ещё ${bad.length - 5}` : ""}`);
  return problems;
}

/** Окружение для дочерних команд: без настроек npm и sheberhana родителя (запуск из `npm test`, из исполнителя). */
export function cleanEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(npm_|SHEBERHANA_)/i.test(k) || k === "NODE_TEST_CONTEXT" || k === "INIT_CWD") continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

/** Отпечаток того, что принадлежит владельцу: plist службы, токен и копии приложения в его папке данных. */
export function ownerFingerprint(userHome: string, env: NodeJS.ProcessEnv): string {
  const home = dataHome(env, userHome);
  const stat = (p: string): string => {
    try {
      const s = fs.statSync(p);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "нет";
    }
  };
  let copies: string[] = [];
  try {
    copies = fs.readdirSync(path.join(home, "app")).sort();
  } catch {
    // папки копий нет — так и запишем
  }
  return JSON.stringify({ plist: stat(plistPath(userHome)), token: stat(path.join(home, "token")), copies });
}

type Log = (line: string) => void;

function run(cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv; capture?: boolean; timeoutMs?: number }): string {
  const r = spawnSync(cmd, args, {
    cwd: o.cwd,
    env: o.env,
    encoding: "utf8",
    timeout: o.timeoutMs ?? 600_000,
    maxBuffer: 64 * 2 ** 20,
    stdio: o.capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
  });
  const line = `${cmd} ${args.join(" ")}`;
  if (r.error) throw new SmokeFail(`не удалось запустить «${line}»: ${r.error.message}`);
  if (r.status !== 0) {
    const tail = o.capture ? `\n${(r.stderr || r.stdout || "").trim().split("\n").slice(-15).join("\n")}` : "";
    throw new SmokeFail(`«${line}» вышла с кодом ${r.status ?? r.signal}${tail}`);
  }
  return o.capture ? r.stdout : "";
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", (err) => reject(new SmokeFail(`не удалось найти свободный порт: ${err.message}`)));
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function get(url: string, token?: string): Promise<{ status: number; type: string; body: string }> {
  const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(5000) });
  return { status: res.status, type: res.headers.get("content-type") ?? "", body: await res.text() };
}

/** Поднять сервис из копии, проверить /api/health и сайт, остановить. */
async function checkService(copy: string, home: string, version: string, log: Log): Promise<void> {
  const port = await freePort();
  if (port === OWNER_PORT) throw new SmokeFail(`свободным оказался порт службы владельца ${OWNER_PORT} — запустите сценарий ещё раз`);
  const base = `http://127.0.0.1:${port}`;
  const out: string[] = [];
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: path.join(copy, "server"),
    env: cleanEnv(process.env, { SHEBERHANA_HOME: home, SHEBERHANA_PORT: String(port), NODE_USE_SYSTEM_CA: "1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exited: string | undefined;
  let spawnError: string | undefined;
  const closed = new Promise<void>((resolve) => {
    child.once("error", (err) => {
      spawnError = err.message;
      resolve();
    });
    child.once("close", (code, signal) => {
      exited = String(code ?? signal);
      resolve();
    });
  });
  const keep = (b: Buffer): void => {
    out.push(b.toString("utf8"));
    if (out.length > 200) out.shift();
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const tail = (): string => out.join("").trim().split("\n").slice(-15).join("\n");
  try {
    log(`сервис: node src/main.ts в ${path.join(copy, "server")}, порт ${port}`);
    const tokenFile = path.join(home, "token");
    const deadline = Date.now() + 60_000;
    let health: { ok?: unknown; version?: unknown } | undefined;
    let last = "ещё не отвечал";
    while (Date.now() < deadline && health === undefined) {
      if (spawnError !== undefined) throw new SmokeFail(`сервис не запустился: ${spawnError}`);
      if (exited !== undefined) throw new SmokeFail(`сервис завершился сам (код ${exited}):\n${tail()}`);
      try {
        if (fs.existsSync(tokenFile)) {
          const r = await get(`${base}/api/health`, fs.readFileSync(tokenFile, "utf8").trim());
          if (r.status === 200) health = JSON.parse(r.body) as { ok?: unknown; version?: unknown };
          else last = `код ${r.status}`;
        }
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      if (health === undefined) await sleep(250);
    }
    if (health === undefined) throw new SmokeFail(`сервис за 60 с не ответил на /api/health (${last}):\n${tail()}`);
    if (health.ok !== true) throw new SmokeFail(`/api/health: ok = ${JSON.stringify(health.ok)}`);
    if (health.version !== version) throw new SmokeFail(`/api/health: версия ${JSON.stringify(health.version)}, в пакете ${version}`);
    log(`/api/health: ok, версия ${version}`);

    const page = await get(`${base}/`);
    const index = fs.readFileSync(path.join(copy, "web", "dist", "index.html"), "utf8");
    if (page.status !== 200 || !page.type.startsWith("text/html")) throw new SmokeFail(`GET /: код ${page.status}, тип «${page.type}» — сайт не отдан`);
    if (!/<html[\s>]/i.test(page.body)) throw new SmokeFail("GET /: в ответе нет HTML");
    const assets = [...index.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
    if (assets.length === 0) throw new SmokeFail("web/dist/index.html не ссылается на /assets/… — сайт не собран");
    for (const a of assets) if (!page.body.includes(a)) throw new SmokeFail(`GET /: отдан не собранный сайт — нет ссылки на ${a}`);
    for (const a of assets) {
      const r = await get(`${base}${a}`);
      if (r.status !== 200 || r.body.length === 0) throw new SmokeFail(`GET ${a}: код ${r.status} — файл сайта не отдан`);
    }
    log(`сайт: GET / — HTML собранного сайта, файлов по ссылкам: ${assets.length}`);
  } finally {
    if (exited === undefined && spawnError === undefined) {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await closed;
      clearTimeout(killer);
    }
    log("сервис остановлен");
  }
}

export type SmokeResult = { archive: string; version: string; build: string };

/** Весь сценарий. Бросает SmokeFail с причиной; временную папку убирает в любом случае. */
export async function smoke(appDir: string, o: { build: boolean; log?: Log }): Promise<SmokeResult> {
  const log: Log = o.log ?? ((line) => console.log(line));
  const userHome = os.homedir();
  const before = ownerFingerprint(userHome, cleanEnv(process.env, {}));

  log("1/5 архив: scripts/pack.ts");
  let archive: string;
  let version: string;
  try {
    version = String((JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")) as { version?: unknown }).version);
    archive = pack(appDir, { build: o.build });
  } catch (err) {
    throw new SmokeFail(`архив не собран: ${err instanceof Error ? err.message : String(err)}`);
  }

  log("2/5 проверка архива");
  const files = run("tar", ["-tzf", archive], { cwd: appDir, capture: true }).split("\n").filter((l) => l !== "");
  const read = (f: string): string => run("tar", ["-xzOf", archive, f], { cwd: appDir, capture: true });
  let manifest: unknown;
  try {
    manifest = JSON.parse(read("package/package.json"));
  } catch (err) {
    throw new SmokeFail(`package/package.json в архиве не читается: ${err instanceof Error ? err.message : String(err)}`);
  }
  const problems = checkArchive(files, manifest, version);
  if (problems.length > 0) throw new SmokeFail(`архив не годен:\n- ${problems.join("\n- ")}`);
  let stamp: { version: string; build: string };
  try {
    stamp = JSON.parse(read(`package/${STAMP}`)) as { version: string; build: string };
  } catch (err) {
    throw new SmokeFail(`package/${STAMP} в архиве не читается: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (stamp.version !== version) throw new SmokeFail(`${STAMP}: версия ${stamp.version}, в app/package.json — ${version}`);
  log(`архив годен: ${files.length} файлов, версия ${version}, сборка ${stamp.build}`);

  let tmp: string;
  try {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-pack-smoke-")));
  } catch (err) {
    throw new SmokeFail(`не удалось создать временную папку в ${os.tmpdir()}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const home = path.join(tmp, "home");
    const empty = path.join(tmp, "empty");
    fs.mkdirSync(home);
    fs.mkdirSync(empty);
    if (path.resolve(home) === path.resolve(dataHome({}, userHome))) throw new SmokeFail("временная папка данных совпала с папкой владельца");
    const env = cleanEnv(process.env, { SHEBERHANA_HOME: home });

    log(`3/5 чистая папка: npx --yes --package <архив> -- sheberhana doctor (SHEBERHANA_HOME=${home})`);
    run("npx", ["--yes", "--package", archive, "--", "sheberhana", "doctor"], { cwd: empty, env });
    const copy = copyDir(home, stamp);
    const got = readStamp(copy);
    if (!got || got.build !== stamp.build) {
      const have = fs.existsSync(path.join(home, "app")) ? fs.readdirSync(path.join(home, "app")).join(", ") || "пусто" : "папки app нет";
      throw new SmokeFail(`копия приложения не создана в ${copy} (в ${path.join(home, "app")}: ${have})`);
    }
    for (const f of ["package-lock.json", "web/dist/index.html", "server/src/main.ts"]) {
      if (!fs.existsSync(path.join(copy, f))) throw new SmokeFail(`в копии нет ${f}`);
    }
    if (fs.readdirSync(empty).length > 0) throw new SmokeFail(`команда оставила файлы в рабочей папке: ${fs.readdirSync(empty).join(", ")}`);
    log(`doctor: код 0, копия ${copy}`);

    log("4/5 зависимости сервиса в копии: npm ci --omit=dev --no-audit --no-fund (сайт не собирается)");
    const distBefore = fs.statSync(path.join(copy, "web", "dist", "index.html")).mtimeMs;
    run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: copy, env });
    if (fs.statSync(path.join(copy, "web", "dist", "index.html")).mtimeMs !== distBefore) throw new SmokeFail("сайт в копии пересобран — так быть не должно");

    log("5/5 сервис из копии");
    await checkService(copy, home, version, log);

    const after = ownerFingerprint(userHome, cleanEnv(process.env, {}));
    if (after !== before) throw new SmokeFail(`служба владельца изменилась за время сценария:\nбыло  ${before}\nстало ${after}`);
    log("служба владельца не тронута: plist, токен и копии в папке данных владельца те же");
    return { archive, version, build: stamp.build };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (import.meta.main) {
  const appDir = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  try {
    const r = await smoke(appDir, { build: !process.argv.includes("--no-build") });
    console.log(`\nпакет рабочий: ${r.archive}`);
    console.log("публикация (владелец):");
    console.log("  npm whoami                 # вход в npm (иначе npm login)");
    console.log("  npm view sheberhana        # имя свободно: 404");
    console.log(`  npm publish ${path.relative(process.cwd(), r.archive) || r.archive}   # с 2FA: --otp <код>`);
  } catch (err) {
    if (!(err instanceof SmokeFail)) throw err;
    console.error(`pack-smoke: ${err.message}`);
    process.exit(1);
  }
}
