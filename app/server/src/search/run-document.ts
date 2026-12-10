import type { Run, Task } from "@sheberhana/shared";

/**
 * Документы для индекса поиска по прошлым запускам. Чистые функции: журнал и база приходят параметрами,
 * файлов и базы здесь никто не читает.
 */

export const RUN_DOC_BODY_MAX_BYTES = 64 * 1024;
export const RUN_DOC_FILES_MAX = 30;
export const RUN_DOC_OUTCOME_MAX = 300;
export const REDACTED = "[скрыто]";

/** Инструменты, чей путь — файл рабочей копии. */
const FILE_TOOLS = new Set(["Edit", "Write", "Read", "MultiEdit", "NotebookEdit", "NotebookRead"]);

export type RunLogEvent = { time: string; type: string; text: string };

export type IndexDoc = {
  kind: "run" | "task";
  title: string;
  body: string;
  files: string[];
  outcome: string;
  at: string;
};

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (\S+)(?: ([\s\S]*))?$/;

/** Строки `<время> <тип> <текст>`; `\n` в тексте возвращается в перевод строки. Битую строку пропускает. */
export function parseRunLog(text: string): RunLogEvent[] {
  const out: RunLogEvent[] = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    out.push({ time: m[1]!, type: m[2]!, text: (m[3] ?? "").replace(/\\n/g, "\n") });
  }
  return out;
}

const SECRET_RES: [RegExp, string][] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, REDACTED],
  [/\b(gh[pousr]_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b((?:[A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|apikey))\s*[=:]\s*)["']?[^\s"',;]+["']?/gi, `$1${REDACTED}`],
];

/** Токены и ключи в тексте → «[скрыто]». */
export function redact(text: string): string {
  let s = text;
  for (const [re, to] of SECRET_RES) s = s.replace(re, to);
  return s;
}

function clip(s: string, max: number): string {
  const chars = Array.from(s.trim());
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("") + "…";
}

/** Не больше `max` байт: начало и конец, посередине пометка. */
export function clipBody(body: string, max = RUN_DOC_BODY_MAX_BYTES): string {
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= max) return body;
  const mark = "\n[… середина пропущена …]\n";
  const room = max - Buffer.byteLength(mark);
  const head = Math.ceil(room / 2);
  const tail = room - head;
  const a = buf.subarray(0, head).toString("utf8").replace(/�+$/, "");
  const b = buf.subarray(buf.length - tail).toString("utf8").replace(/^�+/, "");
  return a + mark + b;
}

/** Путь из вызова инструмента → относительный к рабочей копии; null — вне её. */
function relPath(p: string, taskId: string | null): string | null {
  const path = p.trim();
  if (path === "") return null;
  if (!path.startsWith("/")) return path.replace(/^\.\//, "");
  const marker = taskId ? `/${taskId}/` : null;
  if (marker) {
    const i = path.indexOf(marker);
    return i >= 0 && path.length > i + marker.length ? path.slice(i + marker.length) : null;
  }
  const m = /-wt\/[^/]+\/(.+)$/.exec(path);
  return m ? m[1]! : null;
}

const NOTE_RE = /(?:^|[\s/])(?:sheber|qj) note\s+\S+\s+\S+\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(.+))/;

function noteText(cmd: string): string | null {
  const m = NOTE_RE.exec(cmd);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\"/g, '"').trim() || null;
}

export type RunDocInput = {
  run: Pick<Run, "id" | "started" | "status"> & Partial<Pick<Run, "finished" | "task_id">>;
  task: (Pick<Task, "title"> & Partial<Pick<Task, "id">>) | null;
  logText: string;
};

/** Документ «запуск»: сообщения и заметки агента, затронутые файлы, итог из строки `end`. */
export function buildRunDoc({ run, task, logText }: RunDocInput): IndexDoc {
  const taskId = task?.id ?? run.task_id ?? null;
  const events = parseRunLog(logText);
  const parts: string[] = [];
  const files: string[] = [];
  const seen = new Set<string>();
  let outcome = "";
  for (const ev of events) {
    if (ev.type === "text") {
      parts.push(ev.text);
    } else if (ev.type === "step") {
      const m = /^([A-Za-z]+): ([\s\S]*)$/.exec(ev.text);
      if (!m) continue;
      const [, tool, arg] = m as unknown as [string, string, string];
      if (FILE_TOOLS.has(tool)) {
        const rel = relPath(arg, taskId);
        if (rel !== null && !seen.has(rel) && files.length < RUN_DOC_FILES_MAX) {
          seen.add(rel);
          files.push(redact(rel));
        }
      } else if (tool === "Bash") {
        const note = noteText(arg);
        if (note) parts.push(`заметка: ${note}`);
      }
    } else if (ev.type === "end") {
      outcome = ev.text;
    }
  }
  const title = task?.title ?? `Запуск ${run.id}`;
  return {
    kind: "run",
    title: redact(title),
    body: clipBody(redact(parts.join("\n"))),
    files,
    outcome: clip(redact(outcome || run.status), RUN_DOC_OUTCOME_MAX),
    at: run.finished ?? run.started,
  };
}

/** Текст раздела «## name» без комментариев; null — раздела нет. */
function section(body: string, name: string): string | null {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${name}`);
  if (start < 0) return null;
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    out.push(l);
  }
  return out.join("\n").trim();
}

export type TaskDocInput = Pick<Task, "title" | "scope" | "updated"> & { body: string };

/** Документ «задача»: заголовок, «Цель» и «Итог» в теле, scope как файлы, начало «Итога» как итог. */
export function buildTaskDoc(task: TaskDocInput): IndexDoc {
  const goal = section(task.body, "Цель") ?? "";
  const result = section(task.body, "Итог") ?? "";
  const body = [goal, result ? `Итог: ${result}` : ""].filter((s) => s !== "").join("\n\n");
  const files = task.scope
    .map((s) => s.trim())
    .filter((s) => s !== "" && s !== "-")
    .slice(0, RUN_DOC_FILES_MAX);
  return {
    kind: "task",
    title: redact(task.title),
    body: clipBody(redact(body)),
    files,
    outcome: clip(redact(result), RUN_DOC_OUTCOME_MAX),
    at: task.updated,
  };
}
