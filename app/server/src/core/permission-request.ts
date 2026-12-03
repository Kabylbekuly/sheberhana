import type { DatabaseSync } from "node:sqlite";
import { getProject, updateProject } from "../db/projects.ts";
import type { EngineDenial } from "../engines/types.ts";

// Отказ движка в команде → вопрос владельцу «Разрешить `<префикс>` в проекте?» (помехи №2 и №3 docs/GOAL.md).
// Что разрешать — в details вопроса (JSON), не в тексте варианта: ответ «да» или кнопка выбирают вариант по номеру.

/**
 * Шеллы и обёртки: префикс из двух слов (`bash -c`, `env FOO=1`, `nohup bash`, `timeout 5`) открыл бы любую
 * команду — только целиком.
 */
export const EXACT_ONLY = new Set([
  "bash", "sh", "zsh", "dash", "ksh", "csh", "tcsh", "fish",
  "env", "sudo", "doas", "xargs", "eval",
  "nohup", "timeout", "time", "command", "builtin", "exec", "nice", "stdbuf", "caffeinate",
]);

/**
 * Имя программы: basename первого слова без учёта регистра (`/bin/sh` → `sh`, `PYTHON3` → `python3`): файловая
 * система macOS регистр не различает, `PYTHON3 -c …` запускает тот же интерпретатор.
 */
export function programName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1).toLowerCase();
}

/**
 * Единственное место, где команда получает звёздочку: программа (по basename) → подкоманды, которые не запускают
 * произвольный код из аргументов. Всё остальное разрешается только целой командой.
 */
export const PREFIX_TABLE: Readonly<Record<string, readonly string[]>> = {
  flutter: ["test", "analyze", "pub", "build", "gen-l10n", "format", "doctor"],
  dart: ["format", "analyze", "test", "pub", "fix"],
  npm: ["test", "ci", "install"],
  go: ["test", "build", "vet"],
  cargo: ["test", "build", "check", "clippy"],
};

/** Присваивание переменной перед командой: `FOO=1`, `X=`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Снять присваивания переменных в начале команды (`FOO=1 python3 -c …` → `python3 -c …`): иначе первым словом
 * окажется `FOO=1`, и шелл, обёртка или интерпретатор за ним обойдут проверки. Значение в кавычках не разбираем —
 * null (такую команду не предлагаем).
 */
export function stripAssignments(command: string): string | null {
  const words = command.trim().split(/\s+/).filter((w) => w !== "");
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i]!)) {
    if (/['"\\]/.test(words[i]!)) return null;
    i++;
  }
  return words.slice(i).join(" ");
}

/**
 * Запись команд проекта разрешается только целой командой: первое слово — шелл или обёртка (по basename) или
 * присваивание переменной (`FOO=1 python3` со звёздочкой открыл бы любой код).
 */
export function exactOnly(command: string): boolean {
  const first = command.trim().split(/\s+/)[0] ?? "";
  return ASSIGNMENT.test(first) || EXACT_ONLY.has(programName(first));
}

/** Символы оболочки и шаблона: такую строку в команды проекта не предлагаем (как AgentCommandSchema, плюс `*`). */
const UNSAFE = /[;&|`$<>()\n\r*]/;

/**
 * Интерпретаторы и запускатели пакетов: `python3 -c …`, `node -e …`, `npx -y …` — произвольный код. Префикс у них
 * не сворачивается до имени программы (`Bash(python3:*)` открыл бы всё), а флаг вторым словом — не предлагается.
 */
export const INTERPRETERS = new Set([
  "python", "python3", "node", "npx", "pnpx", "bunx", "uvx", "deno", "bun", "ruby", "perl", "php", "osascript", "awk",
]);

/** Интерпретатор по basename первого слова, с версией в имени тоже (`python3.12`, `/usr/bin/perl5.34`). */
function interpreter(word: string): boolean {
  const name = programName(word);
  return INTERPRETERS.has(name) || /^(python|ruby|perl|php|node)[\d.]+$/.test(name);
}

/** Первые слова частей команды, которые разрешать не нужно: переход по папкам, git и доска разрешены всегда. */
const ALWAYS = new Set(["cd", "git"]);

/** Безобидные перенаправления вывода, которые не мешают предложить команду: `2>&1`, `>/dev/null`, `2> /dev/null`. */
const HARMLESS_REDIRECT = /\s+\d?>&\d(?=\s|$)|\s+\d?>\s*\/dev\/null(?=\s|$)/g;

/** Части составной команды: `cd app && flutter build apk` → `cd app`, `flutter build apk`. */
function segments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|\n]/)
    // сжимаются только пробелы и табы: \r в середине части остаётся и отсекается UNSAFE
    .map((s) => ` ${s}`.replace(HARMLESS_REDIRECT, "").trim().replace(/[ \t]+/g, " "))
    .filter((s) => s !== "");
}

/** Слово команды — шелл, обёртка или интерпретатор (по basename, без учёта регистра). */
function dangerousWord(word: string): boolean {
  return EXACT_ONLY.has(programName(word)) || interpreter(word);
}

/**
 * Запись команд проекта — префиксная (`Bash(<запись>:*)`) только если это ровно «программа подкоманда» из
 * PREFIX_TABLE и ни одно слово записи не шелл, обёртка или интерпретатор. Остальные записи — только целиком.
 */
export function isPrefixRule(entry: string): boolean {
  const words = entry.trim().split(/\s+/).filter((w) => w !== "");
  if (words.length !== 2 || words.some(dangerousWord)) return false;
  return PREFIX_TABLE[programName(words[0]!)]?.includes(words[1]!) ?? false;
}

/** Правило движка для записи команд проекта: ровно то, что видит владелец в вопросе. */
export function permissionRule(entry: string): string {
  const e = entry.trim().replace(/\s+/g, " ");
  return isPrefixRule(e) ? `Bash(${e}:*)` : `Bash(${e})`;
}

/** Команда уже разрешена записью `allowed` (префикс из таблицы — до пробела, остальное — только целиком). */
function covered(segment: string, allowed: string): boolean {
  const a = allowed.trim().replace(/\s+/g, " ");
  if (a === "") return false;
  return isPrefixRule(a) ? segment === a || segment.startsWith(`${a} `) : segment === a;
}

/**
 * Что разрешать для части команды. По умолчанию — команда целиком. Префикс из двух слов — только из PREFIX_TABLE
 * и только если в команде нет шелла, обёртки или интерпретатора (второй слой). Интерпретатор с флагом вторым словом
 * или без второго слова — пустая строка: такое не предлагается совсем.
 */
export function commandPrefix(segment: string): string {
  const bare = stripAssignments(segment);
  if (bare === null) return "";
  const words = bare.split(" ").filter((w) => w !== "");
  if (words.length === 0) return "";
  if (!exactOnly(words[0]!) && interpreter(words[0]!) && (words.length === 1 || words[1]!.startsWith("-"))) return "";
  const prefix = `${words[0]} ${words[1] ?? ""}`;
  if (isPrefixRule(prefix) && !words.some(dangerousWord)) return prefix;
  return words.join(" ");
}

/**
 * Отказы Bash → префиксы, которые можно предложить владельцу, по порядку отказов без повторов. Пропускаются части,
 * уже разрешённые (`allowed` — команды проекта и агента), cd, git, доска (`sheber` по любому пути) и части, где символ
 * оболочки стоит где угодно (не только в префиксе): `cat x > /etc/f` не даёт `cat x`.
 */
export function permissionCandidates(denials: EngineDenial[], allowed: string[]): string[] {
  const out: string[] = [];
  for (const d of denials) {
    if (d.tool !== "Bash" || !d.command) continue;
    for (const raw of segments(d.command)) {
      // символы оболочки — по исходной части: `FOO=$(id) make` исполняет код в присваивании
      if (UNSAFE.test(raw)) continue;
      const seg = stripAssignments(raw);
      if (seg === null || seg === "") continue;
      const first = seg.split(" ")[0]!;
      if (ALWAYS.has(first) || first === "sheber" || first.endsWith("/sheber")) continue;
      if (allowed.some((a) => covered(seg, a))) continue;
      const prefix = commandPrefix(seg);
      if (prefix === "" || out.includes(prefix)) continue;
      out.push(prefix);
    }
  }
  return out;
}

/** Номера вариантов вопроса о разрешении (1-based, как AnswerTask.option). */
export const PERMISSION_ALLOW = 1;
export const PERMISSION_DENY = 2;

/** Что лежит в details вопроса о разрешении. */
export interface PermissionDetails {
  kind: "permission";
  command: string;
  allow: number;
  deny: number;
}

/** Вопрос, варианты и details по списку префиксов (первый — о нём вопрос, остальные перечислены). */
export function permissionQuestion(prefixes: string[]): { question: string; options: string[]; details: string } {
  const [first, ...rest] = prefixes;
  if (first === undefined) throw new Error("permissionQuestion: пустой список команд");
  const more = rest.length > 0 ? ` Ещё отказано: ${rest.map((p) => `\`${p}\``).join(", ")}.` : "";
  const details: PermissionDetails = { kind: "permission", command: first, allow: PERMISSION_ALLOW, deny: PERMISSION_DENY };
  return {
    // правило показано ровно то, что будет добавлено: `Bash(flutter build:*)` — с любыми аргументами, `Bash(make all)` — только эта команда
    question: `Исполнителю нужна команда \`${first}\`. Разрешить в проекте правило \`${permissionRule(first)}\`?${more}`,
    options: [`Разрешить \`${first}\` в проекте`, "Не разрешать"],
    details: JSON.stringify(details),
  };
}

/** details вопроса → данные разрешения; не JSON или чужой вид — null (обычный вопрос агента). */
export function parsePermissionDetails(details: string): PermissionDetails | null {
  if (!details.trim().startsWith("{")) return null;
  try {
    const d = JSON.parse(details) as Partial<PermissionDetails>;
    if (d.kind !== "permission" || typeof d.command !== "string" || d.command.trim() === "" || UNSAFE.test(d.command)) return null;
    if (typeof d.allow !== "number" || typeof d.deny !== "number") return null;
    return { kind: "permission", command: d.command.trim(), allow: d.allow, deny: d.deny };
  } catch {
    return null;
  }
}

/**
 * Ответ на вопрос о разрешении. «Разрешить» — префикс в команды проекта без дублей; «Не разрешать» — ничего не меняет.
 * Возвращает текст заметки в журнал задачи; вариант не из этих двух — null. Вызывается внутри транзакции ответа.
 */
export function applyPermissionAnswer(db: DatabaseSync, projectId: number, d: PermissionDetails, option: number): string | null {
  if (option === d.allow) {
    const project = getProject(db, projectId);
    if (!project) return `владелец разрешил \`${d.command}\`, но проект не найден — команда не добавлена`;
    const commands = project.commands ?? [];
    if (!commands.includes(d.command)) updateProject(db, projectId, { commands: [...commands, d.command] });
    return `владелец разрешил \`${d.command}\` в проекте`;
  }
  if (option === d.deny) return `команда \`${d.command}\` запрещена — обойдись без неё или sheber hold`;
  return null;
}
