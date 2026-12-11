import type { DatabaseSync } from "node:sqlite";
import { LOOK_AROUND_INTERVAL_MIN, LookAroundSchema, LookSuggestionSchema } from "@sheberhana/shared";
import type { LookAround, LookAroundSettings, LookRun, LookSuggestion, Runner, StallCase, Task } from "@sheberhana/shared";
import { actRetry } from "../autopilot/act-retry.ts";
import type { ServiceStall } from "../api/slow-log.ts";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getAutoplay, migrateLookUntils, setAutoplay } from "../autoplay/service.ts";
import { getAutopilot, setAutopilot } from "../db/autopilot.ts";
import { getProject } from "../db/projects.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { getTask } from "../db/tasks.ts";
import { collectConflicts, collectFacts, gitConflictProbe } from "./facts.ts";
import type { ConflictProbe, LookFacts } from "./facts.ts";
import { candidates, hhmm, eveningUntil, pickTop, pruneDismissals } from "./rules.ts";
import type { Candidate, Dismissals } from "./rules.ts";

// «Осмотр»: проход по расписанию (по умолчанию раз в 30 минут) и по кнопке. Результат и отказы «Не сейчас»
// хранятся в settings (ключ look_around_state), как bot-look-around.json у Orca: runs, suggestions, dismissals.
// Маршрут GET отдаёт кэш и запросов «Ждёт меня» не делает. Действия — только существующие операции доски.

export const STATE_KEY = "look_around_state";
export const INTERVAL_KEY = "look_around_interval_min";
export const LLM_KEY = "look_around_llm";
const RUNS_KEEP = 20;
const MINUTE_MS = 60_000;

/**
 * «До вечера» автопилота: что включил осмотр и когда выключить обратно. Сроки автоплея живут в
 * settings.autoplay_until:<pid> (autoplay/service.ts); записи kind "autoplay" остались только в старых базах
 * и переносятся при старте и на каждом тике.
 */
interface Until {
  kind: "autoplay" | "autopilot";
  project_id: number;
  until: string;
}

interface State {
  runs: LookRun[];
  suggestions: LookSuggestion[];
  dismissals: Dismissals;
  untils: Until[];
  restart_pending: boolean;
  hidden: number;
}

const EMPTY: State = { runs: [], suggestions: [], dismissals: {}, untils: [], restart_pending: false, hidden: 0 };

export interface LookDeps {
  db: DatabaseSync;
  board: Pick<Board, "answer" | "resume" | "note" | "update" | "returnByOwner">;
  listRunners: () => Runner[];
  waitTaskFree?: (projectId: number, taskId: string) => Promise<string | null>;
  kickProject?: (projectId: number) => void;
  mergeAll: (projectId: number, onlyId?: string) => Promise<{ id: string; result: string; message: string }[]>;
  startTask: (projectId: number, id: string) => { runner: string };
  resetFuse: (projectId: number) => { resumed: string[] };
  stalls?: () => ServiceStall[];
  stallCases?: () => StallCase[];
  probe?: ConflictProbe;
  /** Перезапуск службы (выход с кодом, по которому launchd поднимет её снова); null — служба не под launchd. */
  restart?: (() => void) | null;
  /** Очередь свободна для перезапуска: пусто — да; иначе — что мешает. */
  busy?: () => string[];
  /** «Почему» сложного случая словами дешёвой модели; null — оставить текст правила. */
  explain?: (c: Candidate) => Promise<string | null>;
  now?: () => Date;
}

/** Правила, чьё «почему» можно доверить модели (когда она включена). */
const COMPLEX = new Set(["branch_conflict", "slow_service", "hold_stale"]);

export function createLookAround(deps: LookDeps) {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  let running: Promise<LookAround> | null = null;

  const migrate = (): void => {
    try {
      migrateLookUntils(db);
    } catch (e) {
      console.error(`осмотр: перенос сроков автоплея не удался: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  migrate();

  function load(): State {
    try {
      const raw = getSetting(db, STATE_KEY);
      if (!raw) return structuredClone(EMPTY);
      const v = JSON.parse(raw) as Partial<State>;
      const suggestions = Array.isArray(v.suggestions) ? v.suggestions.flatMap((s) => {
        const p = LookSuggestionSchema.safeParse(s);
        return p.success ? [p.data] : [];
      }) : [];
      return {
        runs: Array.isArray(v.runs) ? v.runs : [],
        suggestions,
        dismissals: v.dismissals && typeof v.dismissals === "object" ? v.dismissals : {},
        untils: Array.isArray(v.untils) ? v.untils : [],
        restart_pending: v.restart_pending === true,
        hidden: Number(v.hidden) || 0,
      };
    } catch {
      return structuredClone(EMPTY);
    }
  }

  function save(s: State): void {
    setSetting(db, STATE_KEY, JSON.stringify(s));
  }

  function intervalMin(): number {
    const n = Number(getSetting(db, INTERVAL_KEY));
    return Number.isInteger(n) && n >= 5 ? n : LOOK_AROUND_INTERVAL_MIN;
  }

  function llm(): boolean {
    return getSetting(db, LLM_KEY) === "1";
  }

  function view(s: State = load()): LookAround {
    return LookAroundSchema.parse({
      now: nowSecond(now()),
      running: running !== null,
      last_run: s.runs[0] ?? null,
      interval_min: intervalMin(),
      llm: llm(),
      suggestions: s.suggestions,
      hidden: s.hidden,
      restart_pending: s.restart_pending,
    });
  }

  async function facts(): Promise<LookFacts> {
    const base = collectFacts({ db, runners: deps.listRunners(), stalls: deps.stalls?.() ?? [], stallCases: deps.stallCases?.() ?? [], now: now() });
    const conflicts = await collectConflicts(db, base, deps.probe ?? gitConflictProbe);
    return { ...base, conflicts };
  }

  async function doRun(by: LookRun["by"]): Promise<LookAround> {
    const started = Date.now();
    const s = load();
    const had = new Set(Object.keys(s.dismissals));
    let found = 0;
    let error = "";
    try {
      const all = candidates(await facts());
      found = all.length;
      s.dismissals = pruneDismissals(all, s.dismissals);
      const { top, hidden } = pickTop(all, s.dismissals);
      const created = nowSecond(now());
      const prev = new Map(s.suggestions.map((x) => [x.id, x]));
      const out: LookSuggestion[] = [];
      for (const c of top) {
        let why = c.why;
        const old = prev.get(c.id);
        if (old && old.fingerprint === c.fingerprint && old.status === "open") {
          why = old.why; // те же факты — тот же текст, модель второй раз не зовём
        } else if (deps.explain && llm() && COMPLEX.has(c.rule)) {
          try {
            why = (await deps.explain(c))?.trim() || c.why;
          } catch {
            why = c.why;
          }
        }
        out.push(LookSuggestionSchema.parse({ ...c, why, status: "open", created: old?.fingerprint === c.fingerprint ? old.created : created }));
      }
      s.suggestions = out;
      s.hidden = hidden;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const run: LookRun = { at: nowSecond(now()), ms: Date.now() - started, found, error, by };
    // проход шёл долго: сроки, перезапуск и отказы, записанные за это время, не затираем — пишем только свои поля
    const fresh = load();
    fresh.runs = [run, ...s.runs].slice(0, RUNS_KEEP);
    fresh.suggestions = s.suggestions;
    fresh.hidden = s.hidden;
    // отказы, записанные во время прохода (кнопка «сделано»), сохраняем; убранные проходом (prune) не возвращаем
    for (const [k, v] of Object.entries(fresh.dismissals)) if (!had.has(k) && !(k in s.dismissals)) s.dismissals[k] = v;
    fresh.dismissals = s.dismissals;
    save(fresh);
    // проход закончен — ответ уже не «идёт» (running сбрасывается в finally чуть позже)
    return { ...view(fresh), running: false };
  }

  /** Осмотреть сейчас; идущий проход не дублируется — ответ общий. */
  function run(by: LookRun["by"] = "owner"): Promise<LookAround> {
    if (!running) {
      running = doRun(by).finally(() => {
        running = null;
      });
    }
    return running;
  }

  function find(s: State, id: string): LookSuggestion {
    const sug = s.suggestions.find((x) => x.id === id);
    if (!sug) throw new BoardError("not_found", `Предложение «${id}» не найдено — осмотрите заново`);
    return sug;
  }

  /** «Не сейчас»: скрыть до изменения фактов. */
  function dismiss(id: string): LookAround {
    const s = load();
    const sug = find(s, id);
    s.dismissals[id] = { fp: sug.fingerprint, at: nowSecond(now()), why: "dismissed" };
    s.suggestions = s.suggestions.filter((x) => x.id !== id);
    s.hidden += 1;
    save(s);
    return view(s);
  }

  function needTask(pid: number, id: string | undefined): Task {
    if (!id) throw new BoardError("bad_request", "в предложении нет задачи");
    const t = getTask(db, pid, id);
    if (!t) throw new BoardError("not_found", `${id} не найдена`);
    return t;
  }

  async function perform(sug: LookSuggestion): Promise<string> {
    const a = sug.action;
    const pid = a.project_id;
    switch (a.kind) {
      case "merge":
      case "retry_merge": {
        const res = await deps.mergeAll(pid, a.task_id);
        if (res.length === 0) throw new BoardError("conflict", "сливать нечего: задачи уже влиты или не закрыты");
        const merged = res.filter((r) => r.result === "merged").length;
        const bounced = res.filter((r) => r.result === "bounced");
        const parts = [`влито: ${merged} из ${res.length}`];
        if (bounced.length > 0) parts.push(`возвращено агенту: ${bounced.map((r) => r.id).join(", ")}`);
        const skipped = res.filter((r) => r.result === "skipped");
        if (skipped.length > 0) parts.push(`пропущено: ${skipped.map((r) => `${r.id} — ${r.message}`).join("; ")}`);
        return parts.join("; ");
      }
      case "answer": {
        const t = needTask(pid, a.task_id);
        if (t.status !== "hold") throw new BoardError("conflict", `${t.id} уже не на паузе (${t.status})`);
        deps.board.answer(pid, t.id, { option: a.option ?? 1 });
        return `${t.id}: ответ дан, пауза снята`;
      }
      case "resume": {
        const t = needTask(pid, a.task_id);
        if (t.status !== "hold") throw new BoardError("conflict", `${t.id} уже не на паузе (${t.status})`);
        const who = deps.waitTaskFree ? await deps.waitTaskFree(pid, t.id) : null;
        if (who) throw new BoardError("conflict", `${t.id}: на задаче ещё работает ${who}`);
        deps.board.resume(pid, t.id);
        return `${t.id}: пауза снята`;
      }
      case "autoplay_until_evening": {
        const p = getProject(db, pid);
        if (!p) throw new BoardError("not_found", `Проект ${pid} не найден`);
        const until = eveningUntil(now());
        // срок пишется только при включении (false → true); уже включённый автоплей, в том числе бессрочный, не трогаем
        if (!getAutoplay(db, pid).enabled) setAutoplay(db, pid, { enabled: true, until: "evening" }, now());
        deps.kickProject?.(pid);
        return `автоплей «${p.name}» включён до ${hhmm(until)}`;
      }
      case "autopilot_until_evening": {
        const until = eveningUntil(now());
        const was = getAutopilot(db, pid);
        setAutopilot(db, pid, { enabled: true });
        if (!was.enabled) {
          // сразу в свежее состояние: проход или другая кнопка за время ожидания не должны его затереть
          const cur = load();
          cur.untils = [...cur.untils.filter((u) => !(u.kind === "autopilot" && u.project_id === pid)), { kind: "autopilot", project_id: pid, until: nowSecond(until) }];
          save(cur);
        }
        return `автопилот включён до ${hhmm(until)}`;
      }
      case "start_next": {
        const t = needTask(pid, a.task_id);
        const r = deps.startTask(pid, t.id);
        return `${t.id}: запущен исполнитель ${r.runner}`;
      }
      case "switch_engine": {
        if (!a.engine) throw new BoardError("bad_request", "в предложении нет движка");
        const res = await actRetry(
          { db, board: deps.board as never, ...(deps.waitTaskFree ? { waitTaskFree: deps.waitTaskFree } : {}) },
          {
            action: "retry_fallback",
            item_kind: "engine_limit",
            item_key: sug.id,
            project_id: pid,
            task_id: a.task_id,
            engine: a.engine as never,
            ...(a.model ? { model: a.model } : {}),
            reason: `осмотр: ${sug.title}`,
          },
        );
        return res.text;
      }
      case "fuse_reset": {
        const r = deps.resetFuse(pid);
        return `очередь продолжена${r.resumed.length > 0 ? `, сняты с паузы: ${r.resumed.join(", ")}` : ""}`;
      }
      case "restart_when_free": {
        if (!deps.restart) {
          throw new BoardError("conflict", "служба запущена не через launchd — перезапустите её сами: sheberhana restart (без --force)");
        }
        const cur = load();
        cur.restart_pending = true;
        save(cur);
        const why = deps.busy?.() ?? [];
        return why.length === 0 ? "очередь свободна — служба перезапустится сейчас" : `служба перезапустится, когда освободится очередь (сейчас: ${why.length})`;
      }
      case "open":
        return a.href ?? "";
    }
  }

  /** Нажатие кнопки предложения. Отказ операции — ok: false с причиной, предложение помечено failed. */
  async function act(id: string): Promise<{ ok: boolean; text: string; look: LookAround }> {
    const s = load();
    const sug = find(s, id);
    let ok = true;
    let text: string;
    try {
      text = await perform(sug);
    } catch (e) {
      ok = false;
      text = e instanceof Error ? e.message : String(e);
    }
    const fresh = load();
    fresh.suggestions = fresh.suggestions.map((x) => (x.id === id ? { ...x, status: ok ? "done" : "failed", result: text } : x));
    // сделанное не предлагать снова, пока факты те же (например, исполнитель ещё не стартовал)
    if (ok && sug.action.kind !== "open") fresh.dismissals[id] = { fp: sug.fingerprint, at: nowSecond(now()), why: "done" };
    save(fresh);
    if (ok && sug.action.kind === "restart_when_free") maybeRestart();
    return { ok, text, look: view(fresh) };
  }

  /** «До вечера» истекло — выключить обратно; перезапуск ждёт свободной очереди. Раз в минуту. */
  function tick(): void {
    migrate();
    const s = load();
    const t = now().getTime();
    let changed = false;
    const keep: Until[] = [];
    for (const u of s.untils) {
      if (u.kind === "autoplay") {
        keep.push(u); // старая запись: перенос не удался — ждёт следующего тика, молча не теряем
        continue;
      }
      if (new Date(u.until.replace(" ", "T")).getTime() > t) {
        keep.push(u);
        continue;
      }
      changed = true;
      try {
        // автоплей выключает таймер autoplay/service.ts; запись kind "autoplay" сюда не доходит (перенос выше)
        if (u.kind === "autopilot") setAutopilot(db, u.project_id, { enabled: false });
      } catch (e) {
        console.error(`осмотр: не удалось выключить ${u.kind} проекта ${u.project_id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (changed) {
      s.untils = keep;
      save(s);
    }
    maybeRestart();
  }

  function maybeRestart(): void {
    const s = load();
    if (!s.restart_pending || !deps.restart) return;
    if ((deps.busy?.() ?? []).length > 0) return;
    s.restart_pending = false;
    save(s);
    deps.restart();
  }

  function settings(patch: LookAroundSettings): LookAround {
    if (patch.interval_min !== undefined) setSetting(db, INTERVAL_KEY, String(patch.interval_min));
    if (patch.llm !== undefined) setSetting(db, LLM_KEY, patch.llm ? "1" : "0");
    return view();
  }

  /** Пора ли осматривать по расписанию. */
  function due(): boolean {
    const last = load().runs[0];
    if (!last) return true;
    return now().getTime() - new Date(last.at.replace(" ", "T")).getTime() >= intervalMin() * MINUTE_MS;
  }

  return { run, view: () => view(), dismiss, act, tick, settings, due, idle: () => running ?? Promise.resolve(null) };
}

export type LookAroundService = ReturnType<typeof createLookAround>;
