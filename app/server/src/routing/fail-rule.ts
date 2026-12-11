import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_FAIL_RULE, FAIL_RULE_PROBE_HOURS, reliabilityKey } from "@sheberhana/shared";
import type { FailRuleSettings, FailRuleStat, ReliabilitySettings } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getReliabilitySettings } from "../db/fallback.ts";
import { listLimitHits } from "../db/quota.ts";
import { detectAuthLost, detectEngineLimit } from "../engines/limit.ts";
import { classifyRun } from "./reliability.ts";
import type { ReliabilityRun } from "./reliability.ts";

// Правило сбоев: доля сбойных запусков пары движок+модель за последние N суток. Пара выше порога не получает
// задачи кода и планы, раз в сутки ей даётся пробная задача. Считаются запуски исполнителя и техлида.
// Сбой пары: «вышел, не закрыв», потолок ходов, ошибка выполнения (error при расходе) и «не запустился»
// (ответ владельца к плану № 76 от 12.12.2026: у qwen это главный сбой). Сбои окружения — лимит, вход в подписку,
// сеть, перегрузка машины, остановка, перезапуск сервиса — и зацикливание в долю не входят совсем.

export type FailRuleRow = FailRuleStat & { last_started?: string };

/** Текст planning/planner.ts (RESTARTED): план оборвал перезапуск сервиса. Равенство проверяет тест. */
export const PLAN_RESTARTED = "сервис был перезапущен во время планирования";

/** Окно после конца запуска, в котором его сбой ещё пишется в журнал (как в reliability.ts). */
const AFTER_FINISH_MS = 2 * 60_000;
/** Признаки сбоя окружения в журнале задачи: вход (runner/auth-hit.ts), перегрузка (run-watchdog.ts, memory-pause.ts), Jev. */
const ENV_RE = /вход в подписку .+ слетел|машина (была )?перегружена|пауза по памяти|сбой окружения/;
const NETWORK_RE = /network|ENOTFOUND|ECONNRESET|Can't reach the API/i;

/** «YYYY-MM-DD HH:MM[:SS]» + ms → «YYYY-MM-DD HH:MM:SS» (местное время, как пишет core/time.ts). */
function addMs(t: string, ms: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
  if (!m) return t;
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0));
  return nowSecond(new Date(d.getTime() + ms));
}

interface RunRow extends ReliabilityRun {
  role: string;
}

/** Есть ли в журнале запуска признак сбоя окружения (окно то же, что у classifyRun). */
function envInJournal(db: DatabaseSync, run: RunRow): boolean {
  if (run.task_id === null) return false;
  const end = addMs(run.finished ?? run.started, AFTER_FINISH_MS).slice(0, 16);
  const next = db
    .prepare(
      `SELECT MIN(e.id) AS id FROM task_events e
         JOIN runs r ON r.id = e.run_id
        WHERE e.project_id = ? AND e.task_id = ? AND r.task_id = e.task_id AND r.id > ?`,
    )
    .get(run.project_id, run.task_id, run.id) as { id: number | null } | undefined;
  return db
    .prepare(
      `SELECT text FROM task_events
        WHERE project_id = ? AND task_id = ?
          AND (run_id = ? OR (run_id IS NULL AND time >= ? AND time <= ? AND id < ?))`,
    )
    .all(run.project_id, run.task_id, run.id, run.started.slice(0, 16), end, next?.id ?? Number.MAX_SAFE_INTEGER)
    .some((e) => ENV_RE.test(String(e.text)));
}

type Verdict = "fail" | "ok" | "skip";

/** Запуск исполнителя: сбой пары, удача или не в счёт. hitRuns — запуски с записью отказа по лимиту или входу. */
function workerVerdict(db: DatabaseSync, run: RunRow, hitRuns: Set<number>): Verdict {
  const outcome = classifyRun(db, run);
  let fail: boolean;
  if (outcome === "quit" || outcome === "max_turns" || outcome === "start") fail = true;
  // error при расходе и без других признаков — «ошибка выполнения»
  else if (outcome === "ok") fail = run.status === "error";
  else return "skip"; // limit, stopped, network, stuck
  if (!fail) return "ok";
  return hitRuns.has(run.id) || envInJournal(db, run) ? "skip" : "fail";
}

/** Запуск техлида: по итогу его плана (plans.run_id) и расходу. */
function leadVerdict(db: DatabaseSync, run: RunRow, hitRuns: Set<number>): Verdict {
  if (run.status === "stopped" || hitRuns.has(run.id)) return "skip";
  const usage = db.prepare("SELECT status FROM usage WHERE run_id = ?").get(run.id) as { status: string } | undefined;
  const plan = db.prepare("SELECT status, error FROM plans WHERE run_id = ? ORDER BY id DESC LIMIT 1").get(run.id) as
    | { status: string; error: string | null }
    | undefined;
  if (!plan) {
    // запуск техлида без плана: без расхода причина не известна — не в счёт
    if (!usage) return "skip";
    return usage.status === "error_max_turns" ? "fail" : "ok";
  }
  const error = plan.error ?? "";
  if (plan.status === "stopped" || plan.status === "running") return "skip";
  if (error.includes(PLAN_RESTARTED)) return "skip";
  if (detectEngineLimit(run.engine, error) || detectAuthLost(run.engine, error)) return "skip";
  if (usage?.status === "error_max_turns") return "fail";
  if (plan.status !== "failed") return "ok";
  // без расхода — «не запустился»: сеть не в счёт, остальное — сбой пары
  if (!usage && NETWORK_RE.test(error)) return "skip";
  return "fail";
}

/**
 * Состояние правила сбоев по парам движок+модель (ключ — reliabilityKey; пустая модель — своя пара `engine/`):
 * законченные запуски исполнителя и техлида, начатые за последние `rule.days` суток до `now`.
 * `overrides` — ручные пометки владельца (по умолчанию из настроек): «reliable» снимает отключение.
 * `last_started` — начало последнего запуска исполнителя пары (в том числе идущего) за окно.
 */
export function failRuleStats(
  db: DatabaseSync,
  rule: FailRuleSettings,
  now: string = nowSecond(),
  overrides: ReliabilitySettings["overrides"] = getReliabilitySettings(db).overrides,
): Map<string, FailRuleRow> {
  const from = addMs(now, -rule.days * 24 * 3600_000);
  const rows = db
    .prepare(
      `SELECT id, project_id, task_id, role, engine, model, started, finished, status FROM runs
        WHERE role IN ('worker', 'lead') AND started > ? AND started <= ?
        ORDER BY id`,
    )
    .all(from, now)
    .map(
      (r): RunRow => ({
        id: Number(r.id),
        project_id: Number(r.project_id),
        task_id: r.task_id === null || r.task_id === undefined ? null : String(r.task_id),
        role: String(r.role),
        engine: String(r.engine),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        started: String(r.started),
        finished: r.finished === null || r.finished === undefined ? null : String(r.finished),
        status: String(r.status),
      }),
    );
  const hitRuns = new Set<number>();
  for (const h of listLimitHits(db)) if (h.run_id !== null) hitRuns.add(h.run_id);

  const stats = new Map<string, FailRuleRow>();
  for (const run of rows) {
    const key = reliabilityKey(run.engine, run.model);
    let s = stats.get(key);
    if (!s) {
      s = { days: rule.days, runs: 0, failures: 0, share: 0, off: false, probe_due: false };
      stats.set(key, s);
    }
    if (run.role === "worker" && (s.last_started === undefined || run.started > s.last_started)) s.last_started = run.started;
    if (run.status === "running") continue;
    const v = run.role === "lead" ? leadVerdict(db, run, hitRuns) : workerVerdict(db, run, hitRuns);
    if (v === "skip") continue;
    s.runs++;
    if (v === "fail") s.failures++;
  }
  const probeBefore = addMs(now, -FAIL_RULE_PROBE_HOURS * 3600_000);
  for (const [key, s] of stats) {
    s.share = s.runs > 0 ? s.failures / s.runs : 0;
    // слово владельца главнее правила
    s.off = rule.enabled && s.runs >= rule.min_runs && s.share > rule.max_failure_share && overrides[key] !== "reliable";
    s.probe_due = s.off && (s.last_started === undefined || s.last_started < probeBefore);
  }
  return stats;
}

/** Правило для пары без запусков за окно. */
export function emptyFailRuleStat(rule: FailRuleSettings): FailRuleStat {
  return { days: rule.days, runs: 0, failures: 0, share: 0, off: false, probe_due: false };
}

/**
 * Строка для model_reason: «qwen qwen4-max пропущена: сбои 58% за 7 дн. (67 из 116), порог 20%».
 * `threshold` — порог правила (rule.max_failure_share).
 */
export function failRuleNote(
  engine: string,
  model: string | null | undefined,
  stat: FailRuleStat,
  threshold: number = DEFAULT_FAIL_RULE.max_failure_share,
): string {
  const m = model?.trim() ?? "";
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return `${engine}${m ? ` ${m}` : ""} пропущена: сбои ${pct(stat.share)} за ${stat.days} дн. (${stat.failures} из ${stat.runs}), порог ${pct(threshold)}`;
}
