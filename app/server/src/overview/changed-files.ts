import fs from "node:fs";
import { git } from "../git/exec.ts";
import { checkWorktreeGitFile } from "../git/worktree-check.ts";

// Изменённые файлы рабочей копии для пункта «Ждёт меня» о сбое исполнителя (журнал помех № 15). Раньше `git status`
// шёл синхронно на каждый такой пункт при каждом запросе «Ждёт меня» (сайт, телефон, автопилот) — до 5 с на копию,
// и всё это время сервис не отвечал никому. Теперь ответ — из памяти, а устаревшее (старше 30 с) пересчитывается
// асинхронным git в фоне, по одному на копию. Первый вопрос о копии отвечает null («пока не знаю»), следующие — числом.

/** Сколько живёт ответ. */
const TTL_MS = 30_000;
/** Копии, о которых давно не спрашивали, забываются. */
const FORGET_MS = 10 * 60_000;

interface Entry {
  at: number;
  asked: number;
  count: number | null;
  pending: Promise<void> | null;
}

const cache = new Map<string, Entry>();

function refresh(wt: string, e: Entry): void {
  e.pending = (async () => {
    // через обёртку: без хуков и fsmonitor, подменённый .git копии — отказ (SPR-62-SERVER-GIT_HARDEN)
    const r = await git(wt, ["status", "--porcelain"], { timeoutMs: 5000 }).catch(() => null);
    e.count = r && r.code === 0 ? r.stdout.split("\n").filter((l) => l.trim() !== "").length : null;
    e.at = Date.now();
  })().finally(() => {
    e.pending = null;
  });
}

function forgetOld(now: number): void {
  for (const [wt, e] of cache) if (now - e.asked >= FORGET_MS && !e.pending) cache.delete(wt);
}

/** Изменённых файлов в рабочей копии задачи; копии нет, .git копии подменён, git не ответил или ещё считается — null. */
export function changedFiles(wt: string): number | null {
  const now = Date.now();
  forgetOld(now);
  // без запуска процессов: копии нет или её .git указывает не туда — сразу null, прежний ответ не отдаётся
  if (!fs.existsSync(wt) || checkWorktreeGitFile(wt) !== null) {
    cache.delete(wt);
    return null;
  }
  let e = cache.get(wt);
  if (!e) {
    e = { at: 0, asked: now, count: null, pending: null };
    cache.set(wt, e);
  }
  e.asked = now;
  if (!e.pending && now - e.at >= TTL_MS) refresh(wt, e);
  return e.count;
}

/** Дождаться идущих пересчётов (тесты). */
export async function changedFilesSettled(): Promise<void> {
  await Promise.all([...cache.values()].map((e) => e.pending));
}

/** Забыть все ответы (тесты). */
export function forgetChangedFiles(): void {
  cache.clear();
}
