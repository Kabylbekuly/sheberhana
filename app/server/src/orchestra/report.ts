import type { DatabaseSync } from "node:sqlite";
import type { Orchestra, OrchestraMessage, ServerEvent, Task } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import {
  findBuildByPlan,
  getOrchestra,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraBuilds,
  listOrchestraMessages,
  listOrchestraRoles,
  updateOrchestra,
} from "../db/orchestra.ts";
import { getTask, listEvents, listPlanTasks } from "../db/tasks.ts";
import { withTx } from "../db/tx.ts";
import { swarmStats } from "../runner/swarm.ts";
import { TECHLEAD_ANSWER } from "./curator.ts";
import { orchestraSpent } from "./rounds.ts";

// Отчёт оркестра после роя: главная задача закрылась сама → отчёт (Markdown) в оркестр, статус done.

export const REPORT_READY_TEXT = "Рой закончен — отчёт готов";

export interface OrchestraReporterDeps {
  db: DatabaseSync;
  bus: EventBus;
}

export interface OrchestraReporter {
  /** После перезапуска: оркестры в swarm, чья главная уже done, — закрыть так же. */
  resume(): void;
  dispose(): void;
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

/** Длительность по-человечески: «1 ч 05 мин», «12 мин 03 с», «45 с». */
function duration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h} ч ${String(m).padStart(2, "0")} мин`;
  if (m > 0) return `${m} мин ${String(s).padStart(2, "0")} с`;
  return `${s} с`;
}

/** Расход запусков по подзадачам (сумма usage.cost_usd). */
function taskCost(db: DatabaseSync, projectId: number, taskIds: string[]): number {
  if (taskIds.length === 0) return 0;
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(u.cost_usd), 0) AS c FROM runs r JOIN usage u ON u.run_id = r.id
       WHERE r.project_id = ? AND r.task_id IN (${taskIds.map(() => "?").join(", ")})`,
    )
    .get(projectId, ...taskIds) as { c: number | bigint | null };
  return Number(row.c ?? 0);
}

/** Текст отчёта оркестра: цель, чат, команда, рой, вопросы куратору, задачи плана. */
export function orchestraReport(db: DatabaseSync, o: Orchestra): string {
  const builds = listOrchestraBuilds(db, o.id);
  const planBuild =
    (o.plan_id !== null ? findBuildByPlan(db, o.plan_id) : undefined) ?? latestOrchestraBuild(db, o.id);
  const approved = [...builds].reverse().find((b) => b.status === "approved");
  const messages: OrchestraMessage[] = builds.flatMap((b) => listOrchestraMessages(db, b.id));
  const rounds = messages.reduce((max, m) => Math.max(max, m.round), 0);

  const roles = planBuild ? listOrchestraRoles(db, planBuild.id) : [];
  const team = roles.map((r) => {
    const agent = r.agent_id === null ? undefined : getAgent(db, r.agent_id);
    return `- ${r.title} · ${agent ? agent.model || agent.engine : "агент не задан"}`;
  });

  const tasks: Task[] = o.plan_id !== null ? listPlanTasks(db, o.project_id, o.plan_id).filter((t) => t.status !== "old") : [];
  const main = o.main_task_id !== null ? getTask(db, o.project_id, o.main_task_id) : undefined;
  const stats = main ? swarmStats(db, main) : undefined;
  const subIds = tasks.filter((t) => main !== undefined && t.parent_id === main.id).map((t) => t.id);
  const swarm = stats
    ? [
        `- подзадачи влиты: ${stats.subtasks_merged} из ${stats.subtasks_total}`,
        `- по часам: ${duration(stats.wall_seconds)}; агенты работали: ${duration(stats.agent_seconds)}`,
        `- запуски: ${stats.runs}`,
        `- расход задач: ${money(taskCost(db, o.project_id, subIds))}`,
      ]
    : ["- рой не запускался: данных о подзадачах нет"];

  // вопросы куратору — вопросы оркестра по задачам; ответы: техлид — записи в журнале задач, владелец — его сообщения-ответы
  const questions = messages.filter((m) => m.kind === "question" && m.author === "orchestrator" && m.task_id !== null);
  const questionIds = new Set(questions.map((m) => m.id));
  const ownerAnswered = messages.filter((m) => m.author === "owner" && m.reply_to !== null && questionIds.has(m.reply_to)).length;
  const techleadAnswered = tasks.reduce(
    (n, t) => n + listEvents(db, o.project_id, t.id).filter((e) => e.kind === "note" && e.text.startsWith(TECHLEAD_ANSWER)).length,
    0,
  );

  return [
    `# Отчёт оркестра №${o.id}`,
    "",
    "## Цель",
    o.goal,
    "",
    "## Чат",
    `- сборок: ${builds.length}, одобрена: ${approved ? `№${approved.number}` : "нет"}`,
    `- сообщений: ${messages.length}, раундов: ${rounds}`,
    `- расход чата: ${money(orchestraSpent(db, o.id))}`,
    "",
    "## Команда",
    ...(team.length > 0 ? team : ["- нет ролей"]),
    "",
    "## Рой",
    ...swarm,
    "",
    "## Вопросы куратору",
    `- вопросов куратору: ${questions.length} (ответил техлид: ${techleadAnswered}, ответил владелец: ${ownerAnswered})`,
    "",
    "## Задачи",
    ...(tasks.length > 0 ? tasks.map((t) => `- ${t.id} — ${t.title} — ${t.status}`) : ["- нет задач"]),
    "",
  ].join("\n");
}

export function createOrchestraReporter(deps: OrchestraReporterDeps): OrchestraReporter {
  const { db, bus } = deps;
  let disposed = false;

  /** Закрыть оркестр роя: отчёт, статус done, сообщение в чат. Оркестр не в swarm — ничего. */
  function close(id: number): void {
    const o = getOrchestra(db, id);
    if (!o || o.status !== "swarm") return;
    const build = (o.plan_id !== null ? findBuildByPlan(db, o.plan_id) : undefined) ?? latestOrchestraBuild(db, o.id);
    if (!build) return;
    const now = nowSecond();
    const { orchestra, message } = withTx(db, () => {
      const report = orchestraReport(db, o);
      const orchestra = updateOrchestra(db, o.id, { status: "done", report, updated: now });
      const round = listOrchestraMessages(db, build.id).reduce((max, m) => Math.max(max, m.round), 0);
      const message = insertOrchestraMessage(db, {
        build_id: build.id,
        author: "orchestrator",
        kind: "system",
        text: REPORT_READY_TEXT,
        round,
        created: now,
      });
      return { orchestra, message };
    });
    bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message });
    bus.emit({ type: "orchestra.changed", project_id: o.project_id, orchestra });
  }

  function onEvent(e: ServerEvent): void {
    if (disposed) return;
    if (e.type !== "task.changed" || e.task.status !== "done") return;
    const rows = db
      .prepare("SELECT id FROM orchestras WHERE project_id = ? AND status = 'swarm' AND main_task_id = ?")
      .all(e.project_id, e.task.id);
    for (const row of rows) close(Number(row.id));
  }

  const unsubscribe = bus.on(onEvent);

  return {
    resume(): void {
      const rows = db
        .prepare("SELECT id, project_id, main_task_id FROM orchestras WHERE status = 'swarm' AND main_task_id IS NOT NULL ORDER BY id")
        .all();
      for (const row of rows) {
        const main = getTask(db, Number(row.project_id), String(row.main_task_id));
        if (main?.status === "done") close(Number(row.id));
      }
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
    },
  };
}
