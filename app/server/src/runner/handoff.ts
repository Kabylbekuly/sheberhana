import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { listRuns } from "../db/runs.ts";
import { runLogPath } from "./worker-execute.ts";

// Передача задачи другому движку с контекстом (идея из Orca: session-handoff-prompt). Запасная цепочка
// (runner/fallback.ts) запускает следующий движок заново, и он не видит, что успел прошлый: правки лежат в
// worktree, а почему они такие — нет. Перед запуском на другом движке в задание кладётся выжимка журнала прошлого
// запуска: что он писал, какие файлы менял, последние команды и чем кончилось. Без модели и без расхода.

const TEXTS = 6;
const COMMANDS = 6;
const FILES = 20;
const LINE_MAX = 300;
const BLOCK_MAX = 3000;

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "write_file", "replace", "edit"]);

export interface RunDigest {
  texts: string[];
  files: string[];
  commands: string[];
  end: string;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Выжимка журнала запуска (строки «время step|text|end текст»). */
export function digestRunLog(log: string): RunDigest {
  const texts: string[] = [];
  const commands: string[] = [];
  const files = new Set<string>();
  let end = "";
  for (const line of log.split("\n")) {
    const m = /^\S+ \S+ (step|text|end) (.*)$/.exec(line);
    if (!m) continue;
    const [, kind, rest] = m as unknown as [string, string, string];
    const body = rest.replace(/\\n/g, " ").trim();
    if (kind === "text") {
      if (body !== "") texts.push(cut(body, LINE_MAX));
    } else if (kind === "end") {
      end = cut(body, LINE_MAX);
    } else {
      const s = /^([A-Za-z_]+):\s*(.*)$/.exec(body);
      if (!s) continue;
      const [, tool, arg] = s as unknown as [string, string, string];
      if (tool === "Bash" || tool === "run_shell_command") commands.push(cut(arg, 160));
      else if (FILE_TOOLS.has(tool)) {
        const file = arg.split(/\s/)[0] ?? "";
        if (file !== "") files.add(file);
      }
    }
  }
  return { texts: texts.slice(-TEXTS), files: [...files].slice(-FILES), commands: commands.slice(-COMMANDS), end };
}

/**
 * Блок задания исполнителя: прошлый запуск задачи был на другом движке — выжимка его журнала; иначе "".
 * Журнала нет или он пуст — короткая строка без выжимки (правки всё равно могут лежать в worktree).
 */
export function handoffBlock(db: DatabaseSync, pid: number, taskId: string, engine: string, logsDir?: string): string {
  const last = listRuns(db, { projectId: pid, taskId })
    .filter((r) => r.role === "worker" && r.status !== "running")
    .at(-1);
  if (!last || last.engine === engine) return "";
  const head = [
    `Эту задачу до тебя начинал другой движок (${last.engine}${last.model ? ` ${last.model}` : ""}, запуск №${last.id}, ${last.started.slice(0, 16)}) и не закончил.`,
    `Не начинай с нуля: сначала посмотри git status и git log в своей рабочей копии — его правки и коммиты могут быть уже там; продолжай с того места, где он остановился.`,
  ];
  let log = "";
  if (logsDir) {
    try {
      log = fs.readFileSync(runLogPath(logsDir, last.id), "utf8");
    } catch {
      log = "";
    }
  }
  const d = digestRunLog(log);
  const lines = [...head];
  if (d.texts.length > 0) lines.push("Что он писал последним:", ...d.texts.map((t) => `- ${t}`));
  if (d.files.length > 0) lines.push(`Файлы, которые он менял: ${d.files.join(", ")}`);
  if (d.commands.length > 0) lines.push("Его последние команды:", ...d.commands.map((c) => `- ${c}`));
  if (d.end !== "") lines.push(`Чем кончился его запуск: ${d.end}`);
  return cut(lines.join("\n"), BLOCK_MAX);
}
