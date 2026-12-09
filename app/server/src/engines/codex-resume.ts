import type { EngineJob } from "./types.ts";

// Продолжение той же сессии codex (`codex exec resume <thread_id>`): живая сессия задачи после вопроса владельцу
// и ответ на паузу (runner/live-session.ts, db/runs.ts resumeAfterAnswer).

/** id потока codex для `exec resume`: UUID или имя из букв, цифр, «-», «_», не с «-» (иначе CLI прочтёт его флагом). */
export function isCodexThreadId(id: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(id);
}

/** Продолжение — только при обоих полях и подходящем id; неподходящий id — как отсутствие сессии. */
export function codexResumeOf(job: EngineJob): { id: string; prompt: string } | null {
  const id = job.resumeSessionId;
  const prompt = job.resumePrompt;
  return id !== undefined && prompt !== undefined && isCodexThreadId(id) ? { id, prompt } : null;
}

/** Подкоманда продолжения для аргументов `codex exec`: ключи exec — до неё; нет продолжения — пусто. */
export function codexResumeArgs(job: EngineJob): string[] {
  const r = codexResumeOf(job);
  return r ? ["resume", r.id] : [];
}
