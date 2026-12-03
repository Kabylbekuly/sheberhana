import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Orchestra, OrchestraBuild, OrchestraMessage, OrchestraRole, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import {
  findBuildByPlan,
  getOrchestra,
  getOrchestraBuild,
  getOrchestraMessage,
  insertOrchestraMessage,
  latestOrchestraBuild,
  listOrchestraMessages,
  listOrchestraRoles,
} from "../db/orchestra.ts";
import { getProject } from "../db/projects.ts";
import { getTask, listEvents, listPlanTasks } from "../db/tasks.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { exportKb } from "../kb/export.ts";
import { replyTurn } from "./reply.ts";
import type { ReplyDeps, ReplyEngine } from "./reply.ts";
import { CONTRACT_FILE, RESULT_DIR, SPEC_FILE } from "./result-prompt.ts";
import { KB_TEAM_DIR, teamDir } from "./team.ts";

// Куратор роя: подзадача плана оркестра встала в hold с вопросом → вопрос в чат, ход куратора (техлида),
// ответ — в журнал задачи и hold → new. Куратор не знает — вопрос владельцу в том же чате, его ответ — тоже в журнал.

export const CURATOR_DIR = "curator";
export const TECHLEAD_ANSWER = "Ответ техлида:";
export const OWNER_ANSWER = "Ответ владельца:";
export const RETURNED_TEXT = "возвращена в работу";

export interface CuratorDeps {
  db: DatabaseSync;
  bus: EventBus;
  board: Pick<Board, "note" | "resume">;
  engines: Record<string, EngineAdapter>;
  plansDir: string;
  logsDir?: string | undefined;
  /** Папка плана (по умолчанию `<plansDir>/<planId>`, как у планировщика). */
  planDir?: ((planId: number) => string) | undefined;
  maxTurns?: number | undefined;
}

export interface OrchestraCurator {
  /** После перезапуска: подзадачи роя в hold (пауза агента), вопроса по которым в чате ещё нет, — обработать. */
  resume(): void;
  /** Дождаться, пока все ходы куратора закончатся. */
  idle(): Promise<void>;
  dispose(): void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function questionText(task: Pick<Task, "id" | "title" | "hold_reason">): string {
  return `Вопрос исполнителя по задаче ${task.id} «${task.title}»: ${task.hold_reason}`;
}

/** Куратор сборки: роль с phase `curate`, иначе techlead (по ключу или справочнику), иначе первая роль `build`. */
export function pickCurator(roles: OrchestraRole[]): OrchestraRole | undefined {
  return (
    roles.find((r) => r.phase === "curate") ??
    roles.find((r) => r.key === "techlead" || r.from_role === "techlead") ??
    roles.find((r) => r.phase === "build")
  );
}

export function createOrchestraCurator(deps: CuratorDeps): OrchestraCurator {
  const { db, bus, board, engines, plansDir } = deps;
  const planDir = deps.planDir ?? ((id: number) => path.join(plansDir, String(id)));
  /** Очередь ходов на оркестр: ходы куратора одного оркестра — по одному. */
  const queues = new Map<number, Promise<void>>();
  const ctrl = new AbortController();
  let closed = false;

  function enqueue(orchestraId: number, fn: () => Promise<void>): void {
    if (closed) return;
    const prev = queues.get(orchestraId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (!closed) await fn();
      })
      .catch(() => {
        /* ошибки шага уже записаны в чат */
      });
    queues.set(orchestraId, next);
    void next.then(() => {
      if (queues.get(orchestraId) === next) queues.delete(orchestraId);
    });
  }

  const lastRound = (buildId: number) => listOrchestraMessages(db, buildId).reduce((max, m) => Math.max(max, m.round), 0);

  function post(o: Orchestra, build: OrchestraBuild, msg: Omit<Parameters<typeof insertOrchestraMessage>[1], "build_id" | "created" | "round">): OrchestraMessage {
    const m = insertOrchestraMessage(db, { build_id: build.id, round: lastRound(build.id), created: nowSecond(), ...msg });
    bus.emit({ type: "orchestra.message", project_id: o.project_id, orchestra_id: o.id, build: build.number, message: m });
    return m;
  }

  const say = (o: Orchestra, build: OrchestraBuild, text: string, taskId: string | null = null) =>
    post(o, build, { author: "orchestrator", kind: "system", text, ...(taskId ? { task_id: taskId } : {}) });

  /** Оркестр в рое, чей план — план задачи. */
  function swarmOf(task: Task): { o: Orchestra; build: OrchestraBuild } | undefined {
    const planId = task.plan_id;
    if (planId === null || planId === undefined) return undefined;
    const row = db
      .prepare("SELECT id FROM orchestras WHERE project_id = ? AND plan_id = ? AND status = 'swarm' ORDER BY id DESC LIMIT 1")
      .get(task.project_id, planId);
    if (!row) return undefined;
    const o = getOrchestra(db, Number(row.id));
    const build = findBuildByPlan(db, planId) ?? (o ? latestOrchestraBuild(db, o.id) : undefined);
    if (!o || !build || build.orchestra_id !== o.id) return undefined;
    return { o, build };
  }

  function engineFor(role: OrchestraRole): ReplyEngine {
    const agent = role.agent_id === null ? undefined : getAgent(db, role.agent_id);
    if (!agent) throw new Error(`у роли ${role.key} нет агента`);
    const adapter = engines[agent.engine];
    if (!adapter) throw new Error(`движка ${agent.engine} нет в сервисе`);
    return { adapter, engine: agent.engine, ...(agent.model ? { model: agent.model } : {}), agent: agent.name, agent_id: agent.id };
  }

  /** Путь к файлу итога: из папки плана, иначе — выгрузка текста сборки в папку куратора; нет текста — null. */
  async function resultFile(planId: number, dir: string, file: string, text: string): Promise<string | null> {
    const inPlan = path.join(planDir(planId), RESULT_DIR, file);
    if (existsSync(inPlan)) return inPlan;
    if (text.trim() === "") return null;
    const out = path.join(dir, file);
    await fs.writeFile(out, text);
    return out;
  }

  function resumeTask(o: Orchestra, build: OrchestraBuild, taskId: string): void {
    const t = getTask(db, o.project_id, taskId);
    if (t?.status !== "hold") {
      say(o, build, `Ответ записан в журнал задачи ${taskId}; задача уже не на паузе`, taskId);
      return;
    }
    board.resume(o.project_id, taskId);
    say(o, build, `Задача ${taskId} ${RETURNED_TEXT}`, taskId);
  }

  async function curate(projectId: number, taskId: string): Promise<void> {
    const task = getTask(db, projectId, taskId);
    if (!task || task.status !== "hold") return;
    const found = swarmOf(task);
    if (!found) return;
    const { o, build } = found;
    const project = getProject(db, projectId);
    if (!project) return;
    const roles = listOrchestraRoles(db, build.id);
    const curator = pickCurator(roles);
    const question = post(o, build, {
      author: "orchestrator",
      to: curator ? [curator.key] : [],
      kind: "question",
      text: questionText(task),
      task_id: task.id,
    });
    if (!curator) {
      post(o, build, {
        author: "orchestrator",
        to: ["owner"],
        kind: "question",
        text: `В чате нет куратора — ответьте исполнителю по задаче ${task.id}: ${task.hold_reason}`,
        blocking: true,
        reply_to: question.id,
        task_id: task.id,
      });
      return;
    }

    const dir = path.join(teamDir(plansDir, o.id, build.number), CURATOR_DIR);
    let kbDir: string | undefined;
    let spec: string | null = null;
    let contract: string | null = null;
    try {
      await fs.mkdir(dir, { recursive: true });
      spec = await resultFile(task.plan_id!, dir, SPEC_FILE, build.spec);
      contract = await resultFile(task.plan_id!, dir, CONTRACT_FILE, build.contract);
      const kb = await exportKb(db, project.id, path.join(dir, KB_TEAM_DIR));
      if (kb) kbDir = kb.dir;
    } catch (e) {
      say(o, build, `Куратор не смог взяться за вопрос по задаче ${task.id}: ${errorText(e)}; задача остаётся на паузе`, task.id);
      return;
    }

    const about = [
      `вопрос исполнителя по задаче ${task.id} «${task.title}» (сообщение #${question.id}): ${task.hold_reason}.`,
      `Ответь исполнителю по ТЗ (${spec ?? "ТЗ нет"}) и контракту (${contract ?? "контракта нет"}) — прочитай их до ответа;`,
      `твой text целиком уйдёт исполнителю в журнал задачи.`,
      `Если ответа нет ни в ТЗ, ни в контракте и решить сам не можешь — не гадай: задай вопрос владельцу (questions, to: "owner").`,
    ].join(" ");
    const replyDeps: ReplyDeps = {
      db,
      bus,
      ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}),
      project: { id: project.id, path: project.path, main_branch: project.main_branch },
      dir,
      ...(kbDir ? { kbDir } : {}),
      engineFor,
      signal: ctrl.signal,
      ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}),
    };
    const res = await replyTurn(replyDeps, { build, role: curator, about });
    if (closed) return;
    if (!res.answered) {
      say(o, build, `Куратор не ответил по задаче ${task.id} — задача остаётся на паузе`, task.id);
      return;
    }
    const ask = res.messages.find((m) => m.kind === "question" && m.to.includes("owner"));
    if (ask) {
      post(o, build, {
        author: "orchestrator",
        to: ["owner"],
        kind: "question",
        text: `${curator.title} не знает ответа по задаче ${task.id} «${task.title}»: ${ask.text}`,
        blocking: true,
        reply_to: question.id,
        task_id: task.id,
      });
      return;
    }
    const main = res.messages.find((m) => m.kind === "message" && m.author === curator.key);
    const text = main?.text.trim() ?? "";
    if (text === "") {
      say(o, build, `Куратор ответил пустым сообщением по задаче ${task.id} — задача остаётся на паузе`, task.id);
      return;
    }
    board.note(o.project_id, task.id, curator.key, `${TECHLEAD_ANSWER} ${text}`);
    resumeTask(o, build, task.id);
  }

  /** Ответ владельца на вопрос по задаче (сообщение с task_id) — в журнал задачи и hold → new. */
  function ownerAnswer(orchestraId: number, message: OrchestraMessage): void {
    if (message.reply_to === null) return;
    const target = getOrchestraMessage(db, message.reply_to);
    if (!target || target.task_id === null || target.kind !== "question" || target.author !== "orchestrator") return;
    const taskId = target.task_id;
    enqueue(orchestraId, async () => {
      const o = getOrchestra(db, orchestraId);
      if (!o) return;
      const build = getOrchestraBuild(db, target.build_id);
      if (!build || build.orchestra_id !== o.id || !getTask(db, o.project_id, taskId)) return;
      try {
        board.note(o.project_id, taskId, "owner", `${OWNER_ANSWER} ${message.text.trim()}`);
        resumeTask(o, build, taskId);
      } catch (e) {
        say(o, build, `Ответ владельца не записан в задачу ${taskId}: ${errorText(e)}`, taskId);
      }
    });
  }

  function onHold(projectId: number, taskId: string): void {
    const task = getTask(db, projectId, taskId);
    if (!task) return;
    const found = swarmOf(task);
    if (!found) return;
    const { o, build } = found;
    enqueue(o.id, async () => {
      try {
        await curate(projectId, taskId);
      } catch (e) {
        if (!closed) say(o, build, `Куратор не ответил по задаче ${taskId}: ${errorText(e)}; задача остаётся на паузе`, taskId);
      }
    });
  }

  const off = bus.on((e) => {
    if (closed) return;
    if (e.type === "task.event" && e.event.kind === "hold") onHold(e.project_id, e.task_id);
    else if (e.type === "orchestra.message" && e.message.author === "owner") ownerAnswer(e.orchestra_id, e.message);
  });

  function resume(): void {
    const rows = db.prepare("SELECT id FROM orchestras WHERE status = 'swarm' AND plan_id IS NOT NULL ORDER BY id").all();
    for (const row of rows) {
      const o = getOrchestra(db, Number(row.id));
      if (!o || o.plan_id === null) continue;
      const build = findBuildByPlan(db, o.plan_id) ?? latestOrchestraBuild(db, o.id);
      if (!build) continue;
      const asked = new Set(
        listOrchestraMessages(db, build.id)
          .filter((m) => m.kind === "question" && m.author === "orchestrator" && m.task_id !== null)
          .map((m) => `${m.task_id}\u0000${m.text}`),
      );
      for (const t of listPlanTasks(db, o.project_id, o.plan_id)) {
        if (t.status !== "hold" || asked.has(`${t.id}\u0000${questionText(t)}`)) continue;
        const lastHold = [...listEvents(db, o.project_id, t.id)]
          .reverse()
          .find((ev) => ev.kind === "hold" || ev.kind === "hold_owner" || ev.kind === "hold_auto");
        if (lastHold?.kind !== "hold") continue;
        onHold(o.project_id, t.id);
      }
    }
  }

  async function idle(): Promise<void> {
    while (queues.size > 0) await Promise.all([...queues.values()]);
  }

  function dispose(): void {
    closed = true;
    off();
    ctrl.abort();
  }

  return { resume, idle, dispose };
}
