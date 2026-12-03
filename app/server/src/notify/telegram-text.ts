import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Notification, Runner } from "@sheberhana/shared";
import { getProject, listProjects } from "../db/projects.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import type { Keyboard, TgButton } from "./telegram-api.ts";

// Тексты и кнопки сообщений канала Telegram (notify/telegram.ts): база и настройки — аргументами.

export const ANSWER_HINT = "↩️ Ответьте на это сообщение — ответ уйдёт в журнал задачи и снимет её с паузы.";
export const OPTIONS_HINT = "Выберите вариант кнопкой или ответьте на это сообщение своим текстом.";

/** Звёзды кнопок «Влить»: оценка владельца пишется после успешного влития. */
const MERGE_STARS = [5, 4] as const;
const BUTTON_TEXT_MAX = 60;

/** Варианты вопроса `sheber ask` текущей паузы задачи (пусто — вопроса с вариантами нет). */
export function questionOptions(db: DatabaseSync, projectId: number, taskId: string): string[] {
  const row = db.prepare("SELECT options FROM task_questions WHERE project_id = ? AND task_id = ?").get(projectId, taskId) as
    | { options: string }
    | undefined;
  if (!row) return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(row.options));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function buttonText(s: string): string {
  return s.length > BUTTON_TEXT_MAX ? `${s.slice(0, BUTTON_TEXT_MAX - 1)}…` : s;
}

/**
 * Кнопки сообщения: варианты у вопроса; «★ · Влить» и «На паузу» у закрытой, но не влитой задачи.
 * canMerge — подключено ли слияние из Telegram (без него только «На паузу»).
 */
export function keyboardFor(db: DatabaseSync, n: Notification, canMerge: boolean): Keyboard {
  if (!n.task_id) return [];
  const task = getTask(db, n.project_id, n.task_id);
  if (!task) return [];
  if (n.kind === "hold_question") {
    if (task.status !== "hold") return [];
    return questionOptions(db, n.project_id, n.task_id).map((o, i) => [
      { text: buttonText(`${i + 1}. ${o}`), callback_data: `a:${i + 1}` },
    ]);
  }
  if (n.kind === "ready_to_accept") {
    if (task.status !== "done" || task.merged) return [];
    const row: TgButton[] = canMerge ? MERGE_STARS.map((st) => ({ text: `★${st} · Влить`, callback_data: `m:${st}` })) : [];
    row.push({ text: "На паузу", callback_data: "h" });
    return [row];
  }
  return [];
}

/** Текст уведомления; siteUrl — адрес сайта без «/» в конце для относительных ссылок. */
export function formatNotification(db: DatabaseSync, n: Notification, withOptions: boolean, siteUrl: string | undefined): string {
  const lines: string[] = [n.title];
  const project = getProject(db, n.project_id);
  if (project) lines.push(`Проект: ${project.name}`);
  if (n.text.trim() !== "") lines.push("", n.text.trim());
  const link = siteUrl && n.url.startsWith("/") ? `${siteUrl}${n.url}` : n.url;
  if (link) lines.push("", link);
  if (n.kind === "hold_question" && n.task_id) lines.push("", withOptions ? OPTIONS_HINT : ANSWER_HINT);
  return lines.join("\n");
}

/** Ответ на `/status`: кто работает и что ждёт по проектам. */
export function statusText(db: DatabaseSync, listRunners: ((projectId: number) => Runner[]) | undefined): string {
  const out: string[] = [];
  for (const p of listProjects(db)) {
    if (p.archived) continue;
    const runners = (listRunners?.(p.id) ?? []).filter((r) => r.alive);
    const holds = listTasks(db, p.id, { status: ["hold"] });
    if (runners.length === 0 && holds.length === 0) continue;
    out.push(p.name);
    if (runners.length > 0) {
      out.push(`  работают: ${runners.map((r) => (r.task_id ? `${r.name} → ${r.task_id}` : `${r.name} (свободен)`)).join(", ")}`);
    }
    for (const t of holds) {
      const why = t.hold_reason ? ` — ${t.hold_reason}` : "";
      out.push(`  ждёт: ${t.id}${why}`);
    }
  }
  return out.length > 0 ? out.join("\n") : "Никто не работает, ничего не ждёт.";
}
