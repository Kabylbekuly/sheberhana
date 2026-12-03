import type { DatabaseSync } from "node:sqlite";
import { EngineReliabilitySchema, reliabilityKey } from "@sheberhana/shared";
import type { EngineReliability, FailureKind, LastFailure, ReliabilitySettings } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";

// Надёжность движков: по журналу задач решаем, чем кончился каждый запуск исполнителя, и считаем долю сбоев
// по паре движок+модель. Тексты сбоев берутся из журнала как есть (runner/worker-execute.ts, worker-post.ts,
// stuck-detector.ts) — их же считают routing/escalate.ts и report.ts.

export type RunOutcome = FailureKind | "limit" | "stopped" | "ok";

/** Запуск, который нужно классифицировать (строка таблицы runs). */
export interface ReliabilityRun {
  id: number;
  project_id: number;
  task_id: string | null;
  engine: string;
  model?: string | null;
  started: string;
  finished?: string | null | undefined;
  status: string;
}

/** Окно после конца запуска, в котором его сбой ещё пишется в журнал. */
const AFTER_FINISH_MS = 2 * 60_000;

const NOT_CLOSED = "завершился, не закрыв задачу";
const MAX_TURNS = "упёрся в потолок ходов";
const STUCK = "зацикливание:";
const NETWORK_RE = /network|ENOTFOUND|ECONNRESET|Can't reach the API/i;
const STOPPED_RE = /^исполнитель .+ остановлен$|^пауза владельца: запуск .+ прерван$/;

const minute = (t: string) => t.slice(0, 16);

/** «YYYY-MM-DD HH:MM[:SS]» + ms → «YYYY-MM-DD HH:MM:SS» (местное время, как пишет core/time.ts). */
function addMs(t: string, ms: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
  if (!m) return t;
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0));
  return nowSecond(new Date(d.getTime() + ms));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface EventRow {
  id: number;
  text: string;
}

/**
 * События журнала, относящиеся к запуску: привязанные к нему (run_id) и непривязанные в окне
 * от его начала до конца + 2 минуты. Тексты сбоев пишутся без run_id, поэтому окно нужно всегда.
 * Окно обрезается первым событием следующего запуска этой задачи: сбой повтора на другом движке не приписывается прошлому.
 */
function runEvents(db: DatabaseSync, run: ReliabilityRun): EventRow[] {
  if (run.task_id === null) return [];
  const end = minute(addMs(run.finished ?? run.started, AFTER_FINISH_MS));
  const next = db
    .prepare(
      `SELECT MIN(e.id) AS id FROM task_events e
         JOIN runs r ON r.id = e.run_id
        WHERE e.project_id = ? AND e.task_id = ? AND r.task_id = e.task_id AND r.id > ?`,
    )
    .get(run.project_id, run.task_id, run.id) as { id: number | null } | undefined;
  const before = next?.id ?? Number.MAX_SAFE_INTEGER;
  return db
    .prepare(
      `SELECT id, text FROM task_events
        WHERE project_id = ? AND task_id = ?
          AND (run_id = ? OR (run_id IS NULL AND time >= ? AND time <= ? AND id < ?))
        ORDER BY id`,
    )
    .all(run.project_id, run.task_id, run.id, minute(run.started), end, before)
    .map((r) => ({ id: Number(r.id), text: String(r.text) }));
}

interface Classified {
  outcome: RunOutcome;
  text: string;
}

function classify(db: DatabaseSync, run: ReliabilityRun): Classified {
  if (run.status === "stopped") return { outcome: "stopped", text: "" };
  const events = runEvents(db, run);
  const find = (pred: (t: string) => boolean) => events.find((e) => pred(e.text))?.text;
  const stopped = find((t) => STOPPED_RE.test(t));
  if (stopped) return { outcome: "stopped", text: stopped };
  // лимит своего движка; «<другой> — лимит до …, пропущен» в строке выбора модели — про чужой движок, не в счёт
  const limitRe = new RegExp(`лимит движка ${escapeRe(run.engine)} исчерпан`);
  const limit = find((t) => limitRe.test(t));
  if (limit) return { outcome: "limit", text: limit };
  const stuck = find((t) => t.startsWith(STUCK) || t.includes(`: ${STUCK}`));
  if (stuck) return { outcome: "stuck", text: stuck };
  const usage = db.prepare("SELECT status FROM usage WHERE run_id = ?").get(run.id) as { status: string } | undefined;
  const turns = find((t) => t.includes(MAX_TURNS));
  if (usage?.status === "error_max_turns" || turns) return { outcome: "max_turns", text: turns ?? "" };
  const start = find((t) => t.startsWith(`движок ${run.engine} не запустился`));
  if (start) return { outcome: NETWORK_RE.test(start) ? "network" : "start", text: start };
  const quit = find((t) => t.includes(NOT_CLOSED));
  if (quit) return { outcome: "quit", text: quit };
  if (run.status === "error" && !usage) return { outcome: "start", text: "" };
  return { outcome: "ok", text: "" };
}

/** Чем кончился запуск исполнителя: вид сбоя, лимит, остановка или ok. */
export function classifyRun(db: DatabaseSync, run: ReliabilityRun): RunOutcome {
  return classify(db, run).outcome;
}

interface Tally {
  engine: string;
  model: string;
  outcomes: { run: ReliabilityRun; c: Classified }[];
}

function summarize(t: Tally, settings: ReliabilitySettings): EngineReliability {
  const runs = t.outcomes.length;
  const kinds: Partial<Record<FailureKind, number>> = {};
  let failures = 0;
  let streak = 0;
  let streakOpen = true;
  let last: LastFailure | undefined;
  // outcomes — от нового к старому
  for (const { run, c } of t.outcomes) {
    if (c.outcome === "ok") {
      if (streakOpen) streak++;
      continue;
    }
    streakOpen = false;
    const kind = c.outcome as FailureKind;
    failures++;
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (!last) {
      last = {
        time: addMs(run.finished ?? run.started, 0),
        kind,
        ...(run.task_id ? { task_id: run.task_id } : {}),
        text: c.text.slice(0, 500),
      };
    }
  }
  const share = runs > 0 ? failures / runs : 0;
  const override = settings.overrides[reliabilityKey(t.engine, t.model)];
  let unreliable: boolean;
  let source: EngineReliability["source"];
  if (override) {
    unreliable = override === "unreliable";
    source = "override";
  } else if (runs < settings.min_runs) {
    unreliable = false;
    source = "too_few";
  } else {
    unreliable = share > settings.max_failure_share;
    source = "auto";
  }
  return {
    engine: t.engine,
    model: t.model,
    runs,
    failures,
    share,
    streak,
    kinds,
    unreliable,
    source,
    ...(last ? { last_failure: last } : {}),
  };
}

/**
 * Надёжность по парам движок+модель и по движку целиком (`model: ""`): последние `settings.window` запусков
 * исполнителя по задаче, без остановок и лимитов. Запуски, начатые позже `now`, и ещё идущие не считаются.
 */
export function engineReliability(db: DatabaseSync, settings: ReliabilitySettings, now: string = nowSecond()): EngineReliability[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, task_id, engine, model, started, finished, status FROM runs
        WHERE role = 'worker' AND task_id IS NOT NULL AND status != 'running' AND started <= ?
        ORDER BY id DESC`,
    )
    .all(now)
    .map(
      (r): ReliabilityRun => ({
        id: Number(r.id),
        project_id: Number(r.project_id),
        task_id: String(r.task_id),
        engine: String(r.engine),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        started: String(r.started),
        finished: r.finished === null || r.finished === undefined ? null : String(r.finished),
        status: String(r.status),
      }),
    );
  const tallies = new Map<string, Tally>();
  const cache = new Map<number, Classified>();
  const tally = (engine: string, model: string) => {
    const key = reliabilityKey(engine, model);
    let t = tallies.get(key);
    if (!t) {
      t = { engine, model, outcomes: [] };
      tallies.set(key, t);
    }
    return t;
  };
  for (const run of rows) {
    const model = run.model?.trim() ?? "";
    const targets = [tally(run.engine, "")];
    if (model) targets.push(tally(run.engine, model));
    if (targets.every((t) => t.outcomes.length >= settings.window)) continue;
    let c = cache.get(run.id);
    if (!c) {
      c = classify(db, run);
      cache.set(run.id, c);
    }
    if (c.outcome === "stopped" || c.outcome === "limit") continue;
    for (const t of targets) if (t.outcomes.length < settings.window) t.outcomes.push({ run, c });
  }
  // ручная пометка пары без запусков тоже видна
  for (const key of Object.keys(settings.overrides)) {
    if (tallies.has(key)) continue;
    const slash = key.indexOf("/");
    tally(key.slice(0, slash), key.slice(slash + 1));
  }
  const items: EngineReliability[] = [];
  for (const t of tallies.values()) {
    const r = EngineReliabilitySchema.safeParse(summarize(t, settings));
    if (r.success) items.push(r.data);
  }
  return items.sort((a, b) => a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model));
}

/**
 * Помечен ли движок+модель ненадёжным. Без модели — по строке движка целиком. С моделью — по строке пары;
 * у модели без запусков сбои других моделей не в счёт, действует только ручная пометка движка целиком.
 * Нет данных — надёжный.
 */
export function isUnreliable(list: EngineReliability[], engine: string, model?: string | null): boolean {
  const m = model?.trim() ?? "";
  const whole = list.find((r) => r.engine === engine && r.model === "");
  if (!m) return whole?.unreliable ?? false;
  const pair = list.find((r) => r.engine === engine && r.model === m);
  if (pair) return pair.unreliable;
  return whole?.source === "override" ? whole.unreliable : false;
}
