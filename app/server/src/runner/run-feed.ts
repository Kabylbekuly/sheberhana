import fs from "node:fs/promises";
import { RUN_FEED_TITLE_MAX } from "@sheberhana/shared";
import type { RunFeed, RunFeedItem, RunFeedKind } from "@sheberhana/shared";

// Лента запуска: строки лога запуска (`logLine` в worker-execute.ts) → пункты «подумал / прочитал / искал /
// изменил / запустил / спросил / итог». Списки инструментов — по образцу `eventRunStep` (session.ts), но текст
// шага остаётся полным, как в `/log`.

/** Больше стольких байт лога не читаем: берём хвост. */
export const RUN_FEED_MAX_BYTES = 8 * 1024 * 1024;
/** Больше стольких пунктов не отдаём: первые отбрасываются. */
export const RUN_FEED_MAX_ITEMS = 3000;

const LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (\S+)(?: (.*))?$/;
const STEP = /^([\p{L}\d_.:-]+?): ([\s\S]*)$/u;

const ASK_TOOLS = new Set(["askuserquestion", "request_user_input", "ask_user"]);
const READ_TOOLS = new Set(["read", "read_file", "view_file", "readfile", "notebookread"]);
const EDIT_TOOLS = new Set([
  "write", "edit", "multiedit", "notebookedit", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "file_change", "apply_patch",
]);
const RUN_TOOLS = new Set(["bash", "shell", "run_command", "exec_command", "git", "sheber"]);
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec_command"]);
const SEARCH_TOOLS = new Set(["find_by_name", "list_dir", "list_directory", "ls", "webfetch", "web_fetch", "read_url_content"]);

/** Вид шага по инструменту и его тексту. */
export function stepKind(tool: string | null, text: string): RunFeedKind {
  if (tool === null) return "other";
  const t = tool.toLowerCase();
  if (ASK_TOOLS.has(t) || (t === "sheber" && /^ask(?:\s|$)/.test(text)) || (SHELL_TOOLS.has(t) && /^\S*\bsheber ask(?:\s|$)/.test(text))) {
    return "ask";
  }
  if (READ_TOOLS.has(t)) return "read";
  if (EDIT_TOOLS.has(t)) return "edit";
  if (RUN_TOOLS.has(t)) return "run";
  if (SEARCH_TOOLS.has(t) || /grep|glob|search/.test(t)) return "search";
  return "other";
}

/** Одна строка до предела: первая непустая строка текста, лишнее — «…». */
function oneLine(s: string, fallback: string): string {
  const first = s.split(/[\r\n]+/).find((l) => l.trim() !== "")?.trim() ?? "";
  const line = first === "" ? fallback : first;
  return line.length > RUN_FEED_TITLE_MAX ? line.slice(0, RUN_FEED_TITLE_MAX - 1) + "…" : line;
}

/** 1 файл, 2 файла, 5 файлов. */
function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

/** Пути шага чтения или правки: у `file_change` Codex — «update a.ts, add b.ts». */
function stepPaths(tool: string, text: string): string[] {
  if (tool.toLowerCase() !== "file_change") return [text];
  return text
    .split(/,\s+/)
    .map((p) => p.replace(/^(?:add|update|delete|edit)\s+/, "").trim())
    .filter((p) => p !== "");
}

interface Draft {
  kind: RunFeedKind;
  at: string;
  until?: string;
  tool?: string;
  texts: string[];
  /** Пути для заголовка (read/edit) или запросы (search). */
  keys: string[];
  count: number;
}

const MERGE: ReadonlySet<RunFeedKind> = new Set(["read", "search", "edit", "think"]);

/** «<приставка><первая строка текста>»; текст пуст — одна приставка без разделителя. */
function prefixed(prefix: string, sep: string, text: string): string {
  return text.trim() === "" ? prefix : oneLine(`${prefix}${sep}${oneLine(text, "")}`, prefix);
}

function title(d: Draft): string {
  const uniq = [...new Set(d.keys.map((k) => k.trim()).filter((k) => k !== ""))];
  const text = d.texts.join("\n");
  const files = (verb: string) =>
    uniq.length > 1 ? `${verb} ${uniq.length} ${plural(uniq.length, "файл", "файла", "файлов")}` : prefixed(verb, " ", uniq[0] ?? "");
  switch (d.kind) {
    case "start":
      return prefixed("начал", ": ", text);
    case "think":
      return "подумал";
    case "read":
      return files("прочитал");
    case "edit":
      return files("изменил");
    case "search":
      return d.count > 1 ? `искал ${d.count} ${plural(d.count, "раз", "раза", "раз")}` : prefixed("искал", " ", text);
    case "run":
      return prefixed("запустил", " ", text);
    case "ask":
      return "спросил владельца";
    case "note":
      return oneLine(text, "заметка");
    case "owner":
      return oneLine(text, "владелец");
    case "end":
      return prefixed("итог", ": ", text);
    case "other":
      return d.tool ? prefixed(d.tool, ": ", text) : oneLine(text, "шаг");
  }
}

function finish(d: Draft): RunFeedItem {
  const item: RunFeedItem = {
    kind: d.kind,
    at: d.at,
    title: title(d),
    text: d.texts.join(d.kind === "think" ? "\n\n" : "\n"),
    count: d.count,
  };
  if (d.until !== undefined) item.until = d.until;
  if (d.tool !== undefined) item.tool = d.tool;
  return item;
}

/**
 * Разбор лога запуска в пункты ленты. `fallbackAt` — время строк без префикса времени в начале лога
 * (дальше такие строки получают время предыдущей строки). Подряд идущие read / search / edit одного вида
 * и подряд идущие think сливаются в один пункт; run, ask и прочие не сливаются.
 */
export function parseRunFeed(text: string, fallbackAt: string): RunFeedItem[] {
  const out: RunFeedItem[] = [];
  let cur: Draft | null = null;
  let lastAt = fallbackAt;
  const push = (d: Draft) => {
    if (cur && MERGE.has(d.kind) && cur.kind === d.kind) {
      cur.texts.push(...d.texts);
      cur.keys.push(...d.keys);
      cur.count += 1;
      cur.until = d.at;
      return;
    }
    if (cur) out.push(finish(cur));
    cur = d;
  };
  for (const line of text.split(/\r?\n/)) {
    // одиночный `\r` (прогресс вида `10%\r20%`) logLine не экранирует: в пункт он не попадает — пробел
    const raw = line.replace(/\r/g, " ");
    if (raw.trim() === "") continue;
    const m = LINE.exec(raw);
    if (!m) {
      const body = raw.replace(/\\n/g, "\n");
      push({ kind: "other", at: lastAt, texts: [body], keys: [], count: 1 });
      continue;
    }
    const at = m[1]!;
    lastAt = at;
    const type = m[2]!;
    const body = (m[3] ?? "").replace(/\\n/g, "\n");
    if (type === "text") push({ kind: "think", at, texts: [body], keys: [], count: 1 });
    else if (type === "room" || type === "live") push({ kind: "note", at, texts: [body], keys: [], count: 1 });
    // сообщение владельца в окне «Терминал» (runner/live-session.ts)
    else if (type === "owner") push({ kind: "owner", at, texts: [body], keys: [], count: 1 });
    else if (type === "start" || type === "end") push({ kind: type, at, texts: [body], keys: [], count: 1 });
    else if (type === "step") {
      const s = STEP.exec(body);
      const tool = s ? s[1]! : null;
      const rest = s ? s[2]! : body;
      const kind = stepKind(tool, rest);
      const keys = kind === "read" || kind === "edit" ? stepPaths(tool!, rest) : kind === "search" ? [rest] : [];
      const texts = kind === "edit" && tool!.toLowerCase() === "file_change" ? rest.split(/,\s+/) : [rest];
      push({ kind, at, texts, keys, count: 1, ...(tool !== null ? { tool } : {}) });
    } else {
      push({ kind: "other", at, texts: [body], keys: [], count: 1, tool: type });
    }
  }
  if (cur) out.push(finish(cur));
  return out;
}

export interface RunFeedLimits {
  maxBytes?: number;
  maxItems?: number;
}

/**
 * Лента запуска из файла лога. Нет файла — пустая лента. Файл больше `maxBytes` — читается хвост без первой
 * неполной строки; пунктов больше `maxItems` — первые отбрасываются; в обоих случаях `truncated: true`.
 */
export async function readRunFeed(file: string, runId: number, fallbackAt: string, limits: RunFeedLimits = {}): Promise<RunFeed> {
  const maxBytes = limits.maxBytes ?? RUN_FEED_MAX_BYTES;
  const maxItems = limits.maxItems ?? RUN_FEED_MAX_ITEMS;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { run_id: runId, items: [], truncated: false, bytes: 0 };
    throw e;
  }
  let text: string;
  let bytes: number;
  let truncated = false;
  try {
    bytes = (await fh.stat()).size;
    const len = Math.min(bytes, maxBytes);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const { bytesRead } = await fh.read(buf, off, len - off, bytes - len + off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    text = buf.subarray(0, off).toString("utf8");
    if (bytes > maxBytes) {
      truncated = true;
      // первая строка хвоста неполная (и может начинаться с середины символа UTF-8)
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
  } finally {
    await fh.close();
  }
  // в обрезанном хвосте строки без времени в начале ближе к первой строке хвоста со временем, чем к старту запуска
  const firstAt = truncated ? /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \S/m.exec(text)?.[1] : undefined;
  let items = parseRunFeed(text, firstAt ?? fallbackAt);
  if (items.length > maxItems) {
    items = items.slice(items.length - maxItems);
    truncated = true;
  }
  return { run_id: runId, items, truncated, bytes };
}
