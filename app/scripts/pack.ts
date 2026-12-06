// Пакет npm `sheberhana` для установки одной командой: `npx sheberhana`. Запуск из app/: node scripts/pack.ts [--no-build].
// Собирает сайт, раскладывает в app/.pack/sheberhana/ то, что нужно сервису и команде (без тестов и исходников сайта),
// пишет манифест пакета, отметку PACKAGED (версия и сборка) и замок зависимостей только для сервиса, затем npm pack.
// Опубликовать готовый архив — дело владельца: npm publish app/.pack/sheberhana-<версия>.tgz.
// Как пакет ставится у пользователя — bin/bootstrap.js: копия в ~/.sheberhana/app/<версия>-<сборка>, там npm ci --omit=dev.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK, STAMP } from "../bin/bootstrap.js";

/** Что берётся в пакет: пути от app/ (папки — целиком, без тестов). */
export const PACK_PATHS = [
  "bin/sheberhana",
  "bin/bootstrap.js",
  "scripts/sheberhana.ts",
  "scripts/launchd.ts",
  "scripts/doctor.ts",
  "shared/package.json",
  "shared/src",
  "server/package.json",
  "server/src",
  "web/dist",
] as const;

/** Файл не идёт в пакет: тесты, заметки редактора, скрытые файлы. */
export function skipFile(rel: string): boolean {
  const base = path.posix.basename(rel);
  return /\.test\.tsx?$/.test(base) || base.startsWith(".") || base.endsWith("~");
}

type AppManifest = { version: string; engines?: Record<string, string> };

/** Манифест пакета: команда, Node ≥ 24, рабочие области сервиса (их зависимости ставит npm ci в копии). */
export function packageManifest(app: AppManifest): Record<string, unknown> {
  return {
    name: "sheberhana",
    version: app.version,
    description: "Personal AI dev factory: a local task board where Claude, Codex, Gemini and Qwen agents do the work in git branches, review it and merge it",
    keywords: ["claude-code", "ai-agents", "kanban", "codex", "gemini", "orchestrator", "local-first"],
    license: "MIT",
    homepage: "https://github.com/Kabylbekuly/sheberhana#readme",
    repository: { type: "git", url: "git+https://github.com/Kabylbekuly/sheberhana.git" },
    bugs: { url: "https://github.com/Kabylbekuly/sheberhana/issues" },
    type: "module",
    bin: { sheberhana: "bin/sheberhana" },
    engines: { node: app.engines?.node ?? ">=24" },
    os: ["darwin", "linux"],
    workspaces: ["shared", "server"],
    files: [...new Set(PACK_PATHS.map((p) => p.split("/")[0]!)), STAMP, LOCK, "README.md", "LICENSE"],
  };
}

/** Сборка: короткий коммит; незакоммиченные правки — с отметкой времени, чтобы копия у пользователя не устарела. */
export function buildId(sha: string, dirty: boolean, now: Date): string {
  return dirty ? `${sha}-dirty.${Math.floor(now.getTime() / 1000)}` : sha;
}

type Lock = { packages?: Record<string, { extraneous?: boolean }> };

/** Убрать из замка записи, которых в пакете нет (рабочая область сайта остаётся в замке как extraneous). */
export function dropExtraneous<T extends Lock>(lock: T): T {
  const packages = Object.fromEntries(Object.entries(lock.packages ?? {}).filter(([, p]) => !p.extraneous));
  return { ...lock, packages };
}

function copyTree(from: string, to: string, rel: string): number {
  const st = fs.statSync(from);
  if (st.isDirectory()) {
    let n = 0;
    for (const name of fs.readdirSync(from).sort()) n += copyTree(path.join(from, name), path.join(to, name), path.posix.join(rel, name));
    return n;
  }
  if (skipFile(rel)) return 0;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, st.mode & 0o777);
  return 1;
}

function sh(cmd: string, args: string[], cwd: string, capture = false): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (r.status !== 0) throw new Error(`не удалось: ${cmd} ${args.join(" ")} (код ${r.status ?? r.error?.message})`);
  return capture ? r.stdout : "";
}

export function pack(appDir: string, o: { build: boolean; now?: Date }): string {
  const app = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")) as AppManifest;
  if (o.build) sh("npm", ["run", "build"], appDir);
  if (!fs.existsSync(path.join(appDir, "web", "dist", "index.html"))) throw new Error("нет собранного сайта web/dist: npm run build");
  const out = path.join(appDir, ".pack");
  const stage = path.join(out, "sheberhana");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  let files = 0;
  for (const p of PACK_PATHS) files += copyTree(path.join(appDir, p), path.join(stage, p), p);
  const repo = path.dirname(appDir);
  for (const f of ["README.md", "LICENSE"]) fs.copyFileSync(path.join(repo, f), path.join(stage, f));
  fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(packageManifest(app), null, 2)}\n`);
  const sha = sh("git", ["rev-parse", "--short=10", "HEAD"], repo, true).trim();
  const dirty = sh("git", ["status", "--porcelain", "--", "app"], repo, true).trim() !== "";
  const build = buildId(sha, dirty, o.now ?? new Date());
  fs.writeFileSync(path.join(stage, STAMP), `${JSON.stringify({ version: app.version, build })}\n`);
  // замок только сервиса и общей части: от замка репозитория (те же версии), рабочая область сайта выпадает;
  // package-lock.json npm в пакет не кладёт — замок едет под своим именем, копия возвращает ему обычное (bootstrap.js)
  fs.copyFileSync(path.join(appDir, "package-lock.json"), path.join(stage, "package-lock.json"));
  sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
  const lock = JSON.parse(fs.readFileSync(path.join(stage, "package-lock.json"), "utf8")) as Lock;
  fs.writeFileSync(path.join(stage, LOCK), `${JSON.stringify(dropExtraneous(lock), null, 2)}\n`);
  fs.rmSync(path.join(stage, "package-lock.json"));
  const tgz = sh("npm", ["pack", "--pack-destination", out], stage, true).trim().split("\n").at(-1)!;
  const file = path.join(out, tgz);
  console.log(`пакет: ${file} (${files} файлов приложения, сборка ${build}, ${(fs.statSync(file).size / 2 ** 20).toFixed(1)} МБ)`);
  console.log(`проверить: npx --yes ${file} status · опубликовать (владелец): npm publish ${file}`);
  return file;
}

if (import.meta.main) {
  const appDir = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  try {
    pack(appDir, { build: !process.argv.includes("--no-build") });
  } catch (err) {
    console.error(`pack: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
