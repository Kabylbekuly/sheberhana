// Список изменений: запись версии из коммитов слияния на main.
// Запуск из app/: node scripts/changelog.ts --since <тег|коммит> [--version X.Y.Z] [--date YYYY-MM-DD] [--write]
// Читает `git log --first-parent --date=short --format=%H%x09%ad%x09%s <since>..HEAD`.
//  - `Merge task/<ID>: <заголовок>` → запись (ID, область, спринт, заголовок);
//  - прочие коммиты first-parent → группа «Прочее» с темой коммита.
// Печатает Markdown: `## X.Y.Z — дата` (без --version — `## Не выпущено`) и подразделы «Сервис», «Сайт», «Документы», «Прочее».
// --write вставляет раздел в CHANGELOG.md в корне репозитория сразу под шапкой; раздел той же версии заменяется.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Group = "Сервис" | "Сайт" | "Документы" | "Прочее";

export interface Entry {
  /** ID задачи; у прямых коммитов пусто. */
  id: string;
  /** Область — третий сегмент ID (SERVER, WEB…); у прямых коммитов пусто. */
  area: string;
  /** Номер спринта — второй сегмент ID. */
  sprint: number | null;
  title: string;
  group: Group;
}

export const GROUPS: Group[] = ["Сервис", "Сайт", "Документы", "Прочее"];

const SERVICE_AREAS = ["SERVER", "CORE", "BOARD", "SHARED", "ENGINES"];

export const UNRELEASED = "Не выпущено";

/** Подраздел по области задачи; неизвестная область — «Прочее». */
export function groupOf(area: string): Group {
  if (SERVICE_AREAS.includes(area)) return "Сервис";
  if (area === "WEB") return "Сайт";
  if (area === "DOCS") return "Документы";
  return "Прочее";
}

/** Одна строка темы коммита → запись. */
export function parseSubject(subject: string): Entry {
  const s = subject.trim();
  const m = /^Merge task\/(\S+?):\s+(.+)$/.exec(s);
  if (!m) return { id: "", area: "", sprint: null, title: s, group: "Прочее" };
  const id = m[1]!;
  const parts = /^SPR-(\d+)-([A-Z]+)-/.exec(id);
  const area = parts?.[2] ?? "";
  return { id, area, sprint: parts ? Number(parts[1]) : null, title: m[2]!.trim(), group: groupOf(area) };
}

/** Вывод git log (хеш, дата, тема через табуляцию) → записи; пустые строки пропускаются. */
export function parseLog(log: string): Entry[] {
  const out: Entry[] = [];
  for (const line of log.split("\n")) {
    if (line.trim() === "") continue;
    const subject = line.split("\t").slice(2).join("\t");
    if (subject.trim() === "") continue;
    out.push(parseSubject(subject));
  }
  return out;
}

/** Заголовок раздела: `## X.Y.Z — дата` или `## Не выпущено`. */
export function sectionHeading(version?: string, date?: string): string {
  return version ? `## ${version}${date ? ` — ${date}` : ""}` : `## ${UNRELEASED}`;
}

/** Markdown раздела версии; пустые подразделы не печатаются. */
export function renderSection(entries: Entry[], version?: string, date?: string): string {
  const lines = [sectionHeading(version, date)];
  for (const g of GROUPS) {
    const items = entries.filter((e) => e.group === g);
    if (items.length === 0) continue;
    lines.push("", `### ${g}`, "");
    for (const e of items) lines.push(e.id ? `- ${e.title} (${e.id})` : `- ${e.title}`);
  }
  return lines.join("\n") + "\n";
}

const HEADER_STUB = "# Список изменений\n";

/** Заголовок раздела без даты: по нему ищется раздел той же версии. */
const keyOf = (heading: string): string => heading.replace(/^##\s+/, "").split(/\s+—\s+/)[0]!.trim();

/** Вставляет раздел под шапку (всё до первого `## `); раздел с тем же номером версии заменяется. */
export function insertSection(existing: string | null, section: string): string {
  const text = existing === null || existing.trim() === "" ? HEADER_STUB : existing;
  const lines = text.replace(/\n+$/, "").split("\n");
  const starts = lines.flatMap((l, i) => (l.startsWith("## ") ? [i] : []));
  const headEnd = starts[0] ?? lines.length;
  const head = lines.slice(0, headEnd);
  while (head.length > 0 && head[head.length - 1]!.trim() === "") head.pop();
  const key = keyOf(section.split("\n")[0]!);
  const kept: string[] = [];
  starts.forEach((s, n) => {
    const end = starts[n + 1] ?? lines.length;
    if (keyOf(lines[s]!) === key) return;
    const block = lines.slice(s, end);
    while (block.length > 0 && block[block.length - 1]!.trim() === "") block.pop();
    kept.push(block.join("\n"));
  });
  return [head.join("\n"), section.replace(/\n+$/, ""), ...kept].join("\n\n") + "\n";
}

export interface Args {
  since: string;
  version?: string;
  date?: string;
  write: boolean;
}

/** Разбор аргументов; при ошибке — строка с описанием. */
export function parseArgs(argv: string[]): Args | string {
  const args: Args = { since: "", write: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--write") args.write = true;
    else if (a === "--since" || a === "--version" || a === "--date") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return `${a}: нужно значение`;
      if (a === "--since") args.since = v;
      else if (a === "--version") {
        if (!/^\d+\.\d+\.\d+$/.test(v)) return `--version: ожидается X.Y.Z, получено ${v}`;
        args.version = v;
      } else {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return `--date: ожидается YYYY-MM-DD, получено ${v}`;
        args.date = v;
      }
    } else return `неизвестный аргумент ${a}`;
  }
  if (args.since === "") return "нужен --since <тег|коммит>";
  return args;
}

const today = (): string => new Date().toLocaleDateString("sv-SE");

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === "string") {
    console.error(`changelog: ${args}`);
    console.error("Использование: node scripts/changelog.ts --since <тег|коммит> [--version X.Y.Z] [--date YYYY-MM-DD] [--write]");
    return 2;
  }
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const r = spawnSync(
    "git",
    ["log", "--first-parent", "--date=short", "--format=%H%x09%ad%x09%s", `${args.since}..HEAD`],
    { cwd: appDir, encoding: "utf8" },
  );
  if (r.status !== 0) {
    console.error(`changelog: git log не удался: ${(r.stderr || "").trim()}`);
    return 1;
  }
  const section = renderSection(parseLog(r.stdout), args.version, args.version ? (args.date ?? today()) : undefined);
  if (!args.write) {
    process.stdout.write(section);
    return 0;
  }
  const file = path.join(appDir, "..", "CHANGELOG.md");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  fs.writeFileSync(file, insertSection(before, section));
  console.log(`changelog: раздел «${section.split("\n")[0]!.slice(3)}» записан в ${path.relative(process.cwd(), file) || file}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
