import fs from "node:fs";
import path from "node:path";
import type { ListSuggestion, Stack, StackKind, StringSuggestion } from "@sheberhana/shared";

export type StackResult = {
  stacks: Stack[];
  check: StringSuggestion;
  setup: StringSuggestion;
  commands: ListSuggestion;
  conflict_zones: ListSuggestion;
  notes: string[];
};

const MAX_MANIFEST = 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", "vendor", "build", "dist", "target", ".dart_tool", "Pods"]);
const NPM_STUB = "no test specified";

/** Что нашли в одной папке по одному манифесту. */
type Found = {
  dir: string;
  kind: StackKind;
  why: string;
  check?: { cmd: string; why: string };
  setup?: { cmd: string; why: string };
  commands: string[];
  zones: string[];
};

function rel(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

function exists(root: string, dir: string, name: string): boolean {
  return fs.existsSync(path.join(root, dir, name));
}

/** Читает разрешённый манифест; null — нет файла, слишком большой или не читается (с пояснением в notes). */
function readManifest(root: string, dir: string, name: string, notes: string[]): string | null {
  const file = path.join(root, dir, name);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > MAX_MANIFEST) {
    notes.push(`${rel(dir, name)} больше 1 МБ — пропущен`);
    return null;
  }
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    notes.push(`${rel(dir, name)} не удалось прочитать`);
    return null;
  }
}

function readJson(root: string, dir: string, name: string, notes: string[]): Record<string, unknown> | null {
  const text = readManifest(root, dir, name, notes);
  if (text === null) return null;
  try {
    const data: unknown = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // ниже — общее пояснение
  }
  notes.push(`${rel(dir, name)}: не удалось разобрать JSON`);
  return null;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function detectNode(root: string, dir: string, notes: string[]): Found | null {
  if (!exists(root, dir, "package.json")) return null;
  const pkg = readJson(root, dir, "package.json", notes);
  if (!pkg) return null;
  const scripts = obj(pkg.scripts);
  const pj = rel(dir, "package.json");

  let kind: StackKind;
  let lock: string;
  let install: string;
  if (exists(root, dir, "pnpm-lock.yaml")) {
    kind = "pnpm";
    lock = "pnpm-lock.yaml";
    install = "pnpm install --frozen-lockfile";
  } else if (exists(root, dir, "yarn.lock")) {
    kind = "yarn";
    lock = "yarn.lock";
    install = "yarn install --frozen-lockfile";
  } else {
    kind = "npm";
    lock = "package-lock.json";
    install = exists(root, dir, lock) ? "npm ci" : "npm install";
  }
  const hasLock = exists(root, dir, lock);
  const src = hasLock ? `${pj} и ${lock}` : pj;
  const found: Found = {
    dir,
    kind,
    why: hasLock ? `${pj} + ${lock}` : `${pj} без lock-файла`,
    setup: { cmd: install, why: `${src} → ${install}` },
    commands: [`${kind} test`, `${kind} run`, install],
    zones: [rel(dir, lock), pj],
  };

  const testScript = scripts.test;
  if (typeof testScript === "string" && testScript.trim() !== "" && !testScript.includes(NPM_STUB)) {
    let cmd = `${kind} test`;
    if (typeof scripts.typecheck === "string" && scripts.typecheck.trim() !== "") cmd += ` && ${kind} run typecheck`;
    found.check = { cmd, why: `${pj} (scripts.test${cmd.includes("typecheck") ? ", scripts.typecheck" : ""}) → ${cmd}` };
  } else {
    notes.push(`в ${pj} нет scripts.test`);
  }
  return found;
}

function detectPubspec(root: string, dir: string, notes: string[]): Found | null {
  if (!exists(root, dir, "pubspec.yaml")) return null;
  const text = readManifest(root, dir, "pubspec.yaml", notes);
  if (text === null) return null;
  const flutter = /^\s*sdk:\s*["']?flutter["']?\s*$/m.test(text);
  const ps = rel(dir, "pubspec.yaml");
  const tool = flutter ? "flutter" : "dart";
  const found: Found = {
    dir,
    kind: flutter ? "flutter" : "dart",
    why: flutter ? `${ps} (sdk: flutter)` : ps,
    check: { cmd: `${tool} test`, why: `${ps}${flutter ? " (flutter)" : ""} → ${tool} test` },
    setup: { cmd: `${tool} pub get`, why: `${ps} → ${tool} pub get` },
    // Целиком `flutter` и `dart`: analyze, build, gen-l10n, run build_runner нужны в обычной работе.
    commands: flutter ? ["flutter", "dart"] : ["dart"],
    zones: [rel(dir, "pubspec.lock")],
  };
  if (exists(root, dir, "l10n.yaml")) {
    const l10n = readManifest(root, dir, "l10n.yaml", notes) ?? "";
    const m = /^\s*arb-dir:\s*(.+?)\s*$/m.exec(l10n);
    let arb = m ? m[1]!.replace(/^["']|["']$/g, "").replace(/^\.\//, "") : "lib/l10n";
    if (arb === "") arb = "lib/l10n";
    if (!arb.endsWith("/")) arb += "/";
    found.zones.push(rel(dir, arb));
  }
  return found;
}

function detectComposer(root: string, dir: string, notes: string[]): Found | null {
  if (!exists(root, dir, "composer.json")) return null;
  const composer = readJson(root, dir, "composer.json", notes);
  if (!composer) return null;
  const cj = rel(dir, "composer.json");
  const artisan = exists(root, dir, "artisan");
  const found: Found = {
    dir,
    kind: "composer",
    why: artisan ? `${cj} и artisan` : cj,
    setup: { cmd: "composer install", why: `${cj} → composer install` },
    commands: artisan ? ["composer", "php artisan"] : ["composer"],
    zones: [rel(dir, "composer.lock")],
  };
  const phpunitXml = ["phpunit.xml", "phpunit.xml.dist"].find((f) => exists(root, dir, f));
  if (artisan) {
    found.check = { cmd: "php artisan test", why: `${cj} и artisan → php artisan test` };
  } else if (typeof obj(composer.scripts).test !== "undefined") {
    found.check = { cmd: "composer test", why: `${cj} (scripts.test) → composer test` };
  } else if (phpunitXml || "phpunit/phpunit" in obj(composer["require-dev"])) {
    const by = phpunitXml ? `${cj} и ${phpunitXml}` : `${cj} (require-dev phpunit/phpunit)`;
    found.check = { cmd: "vendor/bin/phpunit", why: `${by} → vendor/bin/phpunit` };
  } else {
    notes.push(`в ${cj} не найдено, чем запускать тесты`);
  }
  for (const lang of ["lang", "resources/lang"]) {
    if (exists(root, dir, lang)) {
      found.zones.push(rel(dir, `${lang}/`));
      break;
    }
  }
  if (exists(root, dir, "database/migrations")) found.zones.push(rel(dir, "database/migrations/"));
  return found;
}

function detectPytest(root: string, dir: string, notes: string[]): Found | null {
  const sources = ["pyproject.toml", "requirements.txt"].filter((f) => exists(root, dir, f));
  if (sources.length === 0) return null;
  const withPytest = sources.filter((f) => (readManifest(root, dir, f, notes) ?? "").includes("pytest"));
  if (withPytest.length === 0) {
    notes.push(`в ${sources.map((f) => rel(dir, f)).join(", ")} нет pytest — тесты Python не определены`);
    return null;
  }
  const src = withPytest.map((f) => rel(dir, f)).join(" и ");
  const found: Found = {
    dir,
    kind: "pytest",
    why: `${src} (pytest)`,
    check: { cmd: "python -m pytest", why: `${src} (pytest) → python -m pytest` },
    commands: ["python -m pytest"],
    zones: [],
  };
  let setup: { cmd: string; file: string } | null = null;
  if (exists(root, dir, "uv.lock")) setup = { cmd: "uv sync", file: "uv.lock" };
  else if (exists(root, dir, "poetry.lock")) setup = { cmd: "poetry install", file: "poetry.lock" };
  else if (exists(root, dir, "requirements.txt"))
    setup = { cmd: "pip install -r requirements.txt", file: "requirements.txt" };
  if (setup) {
    found.setup = { cmd: setup.cmd, why: `${rel(dir, setup.file)} → ${setup.cmd}` };
    found.commands.push(setup.cmd);
  }
  for (const lock of ["uv.lock", "poetry.lock"]) if (exists(root, dir, lock)) found.zones.push(rel(dir, lock));
  return found;
}

function detectSimple(root: string, dir: string): Found[] {
  const out: Found[] = [];
  if (exists(root, dir, "Cargo.toml")) {
    const ct = rel(dir, "Cargo.toml");
    out.push({
      dir,
      kind: "cargo",
      why: ct,
      check: { cmd: "cargo test", why: `${ct} → cargo test` },
      commands: ["cargo test", "cargo build"],
      zones: [rel(dir, "Cargo.lock")],
    });
  }
  if (exists(root, dir, "go.mod")) {
    const gm = rel(dir, "go.mod");
    out.push({
      dir,
      kind: "go",
      why: gm,
      check: { cmd: "go test ./...", why: `${gm} → go test ./...` },
      commands: ["go test", "go build"],
      zones: [rel(dir, "go.sum")],
    });
  }
  return out;
}

function detectDir(root: string, dir: string, notes: string[], skipNode: boolean): Found[] {
  const out: Found[] = [];
  if (!skipNode) {
    const node = detectNode(root, dir, notes);
    if (node) out.push(node);
  }
  for (const f of [detectPubspec(root, dir, notes), detectComposer(root, dir, notes), detectPytest(root, dir, notes)])
    if (f) out.push(f);
  out.push(...detectSimple(root, dir));
  return out;
}

function quoteDir(dir: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(dir) ? dir : `'${dir.replace(/'/g, `'\\''`)}'`;
}

function wrap(dir: string, cmd: string): string {
  return dir === "" ? cmd : `(cd ${quoteDir(dir)} && ${cmd})`;
}

function combine(found: Found[], pick: (f: Found) => { cmd: string; why: string } | undefined): StringSuggestion {
  const parts: string[] = [];
  const whys: string[] = [];
  for (const f of found) {
    const s = pick(f);
    if (!s) continue;
    parts.push(wrap(f.dir, s.cmd));
    whys.push(s.why);
  }
  return { value: parts.join(" && "), why: whys.join("; ") };
}

function uniq(items: string[]): string[] {
  return [...new Set(items)];
}

function subdirs(root: string): string[] {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !SKIP_DIRS.has(d.name))
    .map((d) => d.name)
    .sort();
}

/** Если команда проверки начинается с `bash <файл>` или `sh <файл>` — эта часть (до `&&`, `;`, `|`) целиком. */
export function scriptCommand(check: string | undefined): string | null {
  const m = /^\s*((?:bash|sh)\s+[^\s&;|]+(?:\s+[^\s&;|]+)*)/.exec(check ?? "");
  return m ? m[1]!.trim() : null;
}

/** `projectCheck` — уже заданная команда проверки проекта (необязательно). */
export function detectStack(root: string, projectCheck?: string): StackResult {
  const notes: string[] = [];
  const found = detectDir(root, "", notes, false);

  const rootPkg = found.find((f) => f.dir === "" && (f.kind === "npm" || f.kind === "pnpm" || f.kind === "yarn"));
  let workspaces = false;
  if (rootPkg) {
    // package.json уже прочитан без ошибок; повторное чтение — только чтобы узнать workspaces
    const pkg = readJson(root, "", "package.json", []);
    workspaces = pkg !== null && pkg.workspaces !== undefined && pkg.workspaces !== null;
  }

  for (const name of subdirs(root)) {
    const sub = detectDir(root, name, notes, workspaces && exists(root, name, "package.json"));
    found.push(...sub);
  }

  const stacks: Stack[] = found.map((f) => ({ dir: f.dir, kind: f.kind, why: f.why }));
  if (found.length === 0) notes.push("стек не определён — укажите check сами");

  const script = scriptCommand(projectCheck);
  const commands = uniq([...found.flatMap((f) => f.commands), ...(script ? [script] : [])]);
  const zones = uniq(found.flatMap((f) => f.zones));
  const stackWhy = (list: Found[]) => uniq(list.map((f) => f.why)).join("; ");

  return {
    stacks,
    check: combine(found, (f) => f.check),
    setup: combine(found, (f) => f.setup),
    commands: {
      value: commands,
      why: [stackWhy(found.filter((f) => f.commands.length)), script ? `проверка проекта: ${script}` : ""]
        .filter((s) => s !== "")
        .join("; "),
    },
    conflict_zones: { value: zones, why: zones.length ? stackWhy(found.filter((f) => f.zones.length)) : "" },
    notes,
  };
}
