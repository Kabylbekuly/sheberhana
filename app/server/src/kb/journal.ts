import type { DatabaseSync } from "node:sqlite";
import type { KbPage } from "@sheberhana/shared";
import { listPages } from "../db/kb.ts";
import { getTaskDetail } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { createPage, updatePage } from "./pages.ts";
import type { KbAuthor } from "./pages.ts";

// «Журнал задач» — страница проекта, которую сервис пополняет сам при влитии задачи, без запуска модели.

export const JOURNAL_TITLE = "Журнал задач";
const AUTHOR: KbAuthor = { name: "sheberhana", kind: "agent" };
const RESULT_LINES = 3;
const RESULT_MAX = 300;
const TITLE_MAX = 120;

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/** Первые строки раздела «## Итог» без пустых строк и комментариев-шаблонов. */
export function resultExcerpt(body: string): string {
  let inResult = false;
  let comment = false;
  const lines: string[] = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) {
      inResult = line.startsWith("## Итог");
      continue;
    }
    if (!inResult) continue;
    const opens = line.includes("<!--");
    const closes = line.includes("-->");
    const skip = comment || opens || closes;
    if (opens && !closes) comment = true;
    if (closes) comment = false;
    if (skip || line.trim() === "") continue;
    lines.push(oneLine(line));
    if (lines.length >= RESULT_LINES) break;
  }
  return clip(lines.join(" "), RESULT_MAX);
}

/** Роль агента — из записи журнала задачи «Агент: … (имя) — …»; нет записи — владелец задачи. */
function agentRole(events: { text: string }[], owner: string | undefined): string {
  for (const e of [...events].reverse()) {
    const m = /^Агент: .*?\(([^()]+)\)/.exec(e.text);
    if (m) return m[1]!;
  }
  return owner && owner !== "" ? owner : "—";
}

function findJournal(db: DatabaseSync, projectId: number): KbPage | undefined {
  return listPages(db, projectId, { deleted: false }).find((p) => p.title === JOURNAL_TITLE && p.parent_id === null);
}

/** Добавляет строку влитой задачи в «Журнал задач»; true — строка добавлена, false — уже была. */
export function appendJournal(db: DatabaseSync, projectId: number, taskId: string, sha: string): boolean {
  return withTx(db, () => {
    const task = getTaskDetail(db, projectId, taskId);
    if (!task) return false;
    const prefix = `- [[${taskId}]] — `;
    const parts = [
      clip(oneLine(task.title), TITLE_MAX),
      agentRole(task.events, task.owner),
      resultExcerpt(task.body) || "без итога",
      `коммит ${sha}`,
    ];
    const line = `${prefix}${parts.join(" · ")}`;

    const page = findJournal(db, projectId);
    if (!page) {
      createPage(db, projectId, { title: JOURNAL_TITLE, kind: "free", body: `${line}\n`, role: null }, AUTHOR);
      return true;
    }
    if (page.body.split("\n").some((l) => l.startsWith(prefix))) return false;
    const body = `${page.body.replace(/\s+$/, "")}${page.body.trim() === "" ? "" : "\n"}${line}\n`;
    updatePage(db, projectId, page.id, { body, note: `влита ${taskId}` }, AUTHOR);
    return true;
  });
}
