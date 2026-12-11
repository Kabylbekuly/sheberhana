import type { DatabaseSync } from "node:sqlite";
import { EXAM_DEFAULT_BUDGET_USD, ExamSeriesSchema } from "@sheberhana/shared";
import type { ExamSeries, StartExamSeries } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import {
  finishExamSeries,
  getExamSeries,
  insertExamSeries,
  linkExam,
  listExamSeries,
  runningExamSeries,
  seriesCost,
  seriesExamIds,
} from "../db/exam-series.ts";
import type { ExamSeriesRow } from "../db/exam-series.ts";
import { getProject } from "../db/projects.ts";
import { listTasks } from "../db/tasks.ts";
import { getPlanThreshold, planPctFor, planProviders, windowsForModel } from "../quota/plan-usage.ts";
import type { ExamRunner } from "./exam.ts";

// Серия экзаменов: последовательный драйвер поверх ExamRunner. Каждый вид работы × каждая модель, по одному
// экзамену за раз; перед каждым — потолок расхода серии и запас лимита подписки движка. Окно лимита серия не
// ждёт: останавливается с причиной, владелец запускает её снова.

export const SERIES_STOP_REASON = "остановлена владельцем";
export const SERIES_RESTART_REASON = "сервис перезапущен — серия прервана";

const SHA_RE = /^[0-9a-f]{7,40}$/i;

/** Виды работы проекта, где влитых задач с коммитом слияния не меньше `size`; по алфавиту. */
export function seriesAreas(db: DatabaseSync, projectId: number, size: number): string[] {
  const count = new Map<string, number>();
  for (const t of listTasks(db, projectId, { status: ["done", "old"] })) {
    if (t.merged === undefined || !SHA_RE.test(t.merged)) continue;
    count.set(t.area, (count.get(t.area) ?? 0) + 1);
  }
  return [...count.entries()]
    .filter(([, n]) => n >= size)
    .map(([area]) => area)
    .sort();
}

export interface ExamSeriesDeps {
  db: DatabaseSync;
  exams: Pick<ExamRunner, "start" | "stop" | "idle" | "view">;
  log?: (line: string) => void;
  /** Загрузка подписки движка, 0..100; undefined — данных нет. По умолчанию planPctFor. */
  planPct?: (engine: string, model: string) => number | undefined;
}

export function createExamSeries(deps: ExamSeriesDeps) {
  const { db, exams } = deps;
  const log = deps.log ?? (() => undefined);
  const planPct = deps.planPct ?? ((engine: string, model: string) => planPctFor(db, engine, model));
  const live = new Map<number, { ac: AbortController; done: Promise<void>; examId: number | null }>();

  function view(id: number): ExamSeries | null {
    const s = getExamSeries(db, id);
    if (!s) return null;
    return ExamSeriesSchema.parse({ ...s, cost_usd: seriesCost(db, id), exam_ids: seriesExamIds(db, id) });
  }

  function list(projectId: number): ExamSeries[] {
    return listExamSeries(db, projectId).map((s) => view(s.id)!);
  }

  /** Серии, оставшиеся running с прошлого запуска сервиса: вести их некому — остановлены. */
  function resume(): void {
    for (const s of runningExamSeries(db)) {
      if (live.has(s.id)) continue;
      finishExamSeries(db, s.id, "stopped", nowSecond(), SERIES_RESTART_REASON);
    }
  }

  function start(projectId: number, req: StartExamSeries): ExamSeries {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    if (project.archived) throw new BoardError("bad_request", `Проект ${project.name} отключён`);
    // без await до вставки: параллельный POST увидит running-серию и получит 409
    if (live.size > 0 || runningExamSeries(db).length > 0) {
      throw new BoardError("conflict", "Серия экзаменов уже идёт — дождитесь её или остановите");
    }
    const given = [...new Set(req.areas ?? [])];
    const areas = given.length > 0 ? given : seriesAreas(db, projectId, req.size);
    if (areas.length === 0) {
      throw new BoardError("bad_request", `Нет видов работы, где влитых задач с коммитом слияния не меньше ${req.size}`);
    }
    const series = insertExamSeries(db, {
      project_id: projectId,
      models: req.models.map((m) => ({ engine: m.engine, model: m.model })),
      areas,
      size: req.size,
      budget_usd: req.budget_usd,
      started: nowSecond(),
    });
    const ac = new AbortController();
    const entry = { ac, done: Promise.resolve(), examId: null as number | null };
    live.set(series.id, entry);
    entry.done = runSeries(series, entry)
      .catch((e) => {
        finishExamSeries(db, series.id, "failed", nowSecond(), e instanceof Error ? e.message : String(e));
        log(`серия ${series.id}: сбой — ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => live.delete(series.id));
    return view(series.id)!;
  }

  /** Время сброса самого загруженного окна движка для модели; неизвестно — «неизвестен». */
  function resetsAt(engine: string, model: string): string {
    const p = planProviders(db).find((x) => x.engine === engine && x.account_id === undefined);
    const ws = windowsForModel(p?.windows ?? [], model);
    if (ws.length === 0) return "неизвестен";
    const top = ws.reduce((a, b) => (b.used_pct > a.used_pct ? b : a));
    return top.resets_at ?? "неизвестен";
  }

  const usd = (n: number) => `$${n.toFixed(2)}`;

  async function runSeries(series: ExamSeriesRow, entry: { ac: AbortController; examId: number | null }): Promise<void> {
    const signal = entry.ac.signal;
    const stopSeries = (reason: string) => {
      finishExamSeries(db, series.id, "stopped", nowSecond(), reason);
      log(`серия ${series.id}: остановлена — ${reason}`);
    };
    let ran = 0;
    const skipped: string[] = [];
    for (const area of series.areas) {
      for (const m of series.models) {
        if (signal.aborted || getExamSeries(db, series.id)?.status !== "running") return;
        const spent = seriesCost(db, series.id);
        if (spent >= series.budget_usd) {
          stopSeries(`потолок расхода серии: ${usd(spent)} из ${usd(series.budget_usd)}`);
          return;
        }
        // сбой чтения лимита не считается «лимита нет»: ошибка уходит в catch, серия failed
        const pct = planPct(m.engine, m.model);
        if (pct !== undefined && pct >= getPlanThreshold(db)) {
          stopSeries(`лимит ${m.engine}: ${Math.round(pct)}%, сброс ${resetsAt(m.engine, m.model)}`);
          return;
        }
        const budget = Math.min(series.budget_usd - spent, EXAM_DEFAULT_BUDGET_USD);
        let examId: number;
        try {
          const exam = await exams.start(series.project_id, {
            engine: m.engine,
            model: m.model,
            size: series.size,
            area,
            budget_usd: budget,
          });
          examId = exam.id;
        } catch (e) {
          // нет задач вида или нет движка — пара пропускается; занятый экзаменатор и прочее — сбой серии
          if (e instanceof BoardError && e.code === "bad_request") {
            skipped.push(`${area} × ${m.model}: ${e.message}`);
            log(`серия ${series.id}: ${area} × ${m.engine}/${m.model} пропущен — ${e.message}`);
            continue;
          }
          throw e;
        }
        linkExam(db, series.id, examId);
        entry.examId = examId;
        // stop пришёл, пока экзамен запускался: остановить его здесь, stop о нём ещё не знал
        if (signal.aborted) await exams.stop(examId).catch(() => null);
        await exams.idle(examId);
        entry.examId = null;
        ran++;
        log(`серия ${series.id}: экзамен ${examId} (${area} × ${m.engine}/${m.model}) — ${exams.view(examId)?.status ?? "?"}`);
      }
    }
    if (signal.aborted) return;
    const tail = skipped.length > 0 ? `; пропущено: ${skipped.length} (${skipped.join("; ")})`.slice(0, 1000) : "";
    finishExamSeries(db, series.id, "finished", nowSecond(), `прогнано экзаменов: ${ran}${tail}`);
  }

  /** Остановить серию и её текущий экзамен. */
  async function stop(id: number): Promise<ExamSeries | null> {
    const s = getExamSeries(db, id);
    if (!s) return null;
    const l = live.get(id);
    if (s.status !== "running" && !l) throw new BoardError("conflict", "Серия не идёт — останавливать нечего");
    finishExamSeries(db, id, "stopped", nowSecond(), SERIES_STOP_REASON);
    if (l) {
      l.ac.abort();
      // экзамен мог закончиться сам между проверкой и остановкой — это не ошибка остановки серии
      if (l.examId !== null) await exams.stop(l.examId).catch(() => null);
      await l.done;
    }
    return view(id);
  }

  /** Дождаться конца серии (тесты). */
  async function idle(id: number): Promise<void> {
    await live.get(id)?.done;
  }

  return { start, stop, view, list, resume, idle };
}

export type ExamSeriesDriver = ReturnType<typeof createExamSeries>;
