import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_MAX_RUNNERS, ROLE_RIGHTS, connectionAllowed, engineProvider } from "@sheberhana/shared";
import type { Agent, AgentRole, StartAgent, StartRunners, StartRunnersResult, Task } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent, getModelByKey } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { PauseBook } from "./memory-pause.ts";

// Запуск исполнителей пула (runner/pool.ts): обычные, созданный агент и исполнитель дня/роя.

const REVIEW_WARNING =
  "Внимание: проверка включена, а исполнитель один — свою работу он не проверяет, проверять будет некому: задачи останутся на проверке. Запустите хотя бы двух";

/** Запись исполнителя пула в памяти. */
export interface Entry extends PauseBook {
  projectId: number;
  name: string;
  taskId: string | null;
  /** YYYY-MM-DD HH:MM:SS — когда исполнитель запущен. */
  since: string;
  alive: boolean;
  idle: boolean;
  reason?: string;
  /** Почему живой исполнитель ждёт («ждёт движок claude: 6/6»). */
  waiting?: string;
  ac: AbortController;
  finished: Promise<void>;
  lines: string[];
  agentId?: number;
  role?: AgentRole;
}

/** Что запустить: общая часть start, startAgent, startOnly и возобновления. */
export interface Spawn {
  projectId: number;
  name: string;
  area?: string;
  engine: string;
  review: boolean;
  autoMerge: boolean;
  budget: { usd?: number; tokens?: number };
  runStart: string;
  agent?: Agent;
  only?: (task: Task) => boolean;
}

/** Ядро пула, которое делят запуск и возобновление; spawn живёт в pool.ts. */
export interface PoolCore {
  db: DatabaseSync;
  engines: Record<string, EngineAdapter>;
  entries: Map<string, Entry>;
  key: (projectId: number, name: string) => string;
  ofProject: (projectId: number) => Entry[];
  spawn: (s: Spawn) => Entry;
  admit: () => string | null;
  reap: (projectId: number, minutes?: number) => string[];
  freeName: (projectId: number, prefix: string, taken: Set<string>) => string;
}

export function createStarters(core: PoolCore) {
  const { db, engines, entries, key, ofProject, spawn, admit, reap, freeName } = core;

  /**
   * Исполнитель дня: безымянный, префикс `day`, движок claude, проверка и auto_merge — из проекта, без потолка.
   * Берёт только задачи, для которых `only` вернул true, и выходит, когда брать нечего.
   * Имя — первое свободное `day-N` не из `avoidNames`; `finished` разрешается причиной выхода.
   */
  function startOnly(
    projectId: number,
    req: {
      only: (task: Task) => boolean;
      avoidNames?: string[];
      /** Префикс имени; по умолчанию `day` (рой — `swarm`). */
      prefix?: string;
    },
  ): { name: string; finished: Promise<string> } {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    reap(projectId, 60);
    const name = freeName(projectId, req.prefix ?? "day", new Set(req.avoidNames ?? []));
    const entry = spawn({
      projectId,
      name,
      engine: "claude",
      review: project.review,
      autoMerge: project.auto_merge,
      budget: {},
      runStart: nowSecond(),
      only: req.only,
    });
    return { name, finished: entry.finished.then(() => entry.reason ?? "") };
  }

  async function start(projectId: number, req: StartRunners): Promise<StartRunnersResult> {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    reap(projectId, 60);
    const runStart = nowSecond();
    const engine = req.engine ?? "claude";
    const area = req.area || undefined;
    let prefix = (area ?? "dev").toLowerCase();
    if (engine !== "claude") prefix = area ? `${prefix}-${engine}` : engine;
    const review = project.review;
    const autoMerge = req.auto_merge ?? project.auto_merge;
    const budget: { usd?: number; tokens?: number } = {};
    if (req.budget_usd !== undefined) budget.usd = req.budget_usd;
    if (req.budget_tokens !== undefined) budget.tokens = req.budget_tokens;

    const alive = ofProject(projectId).filter((e) => e.alive).length;
    const othersAlive = alive > 0;
    const result: StartRunnersResult = { started: [] };
    if (review && req.count === 1 && !othersAlive) result.warning = REVIEW_WARNING;
    // предел проекта «Исполнителей одновременно» — тот же, что у автоплея и «Запустить сейчас»
    const max = project.max_runners ?? DEFAULT_MAX_RUNNERS;

    const taken = new Set<string>();
    for (let n = 0; n < req.count; n++) {
      if (alive + n >= max) {
        const why = `исполнителей уже ${alive + n} из ${max} — это предел проекта («Исполнителей одновременно» в настройках проекта)`;
        if (n === 0) throw new BoardError("conflict", `Исполнитель не запущен: ${why}`);
        result.warning = `Запущено ${n} из ${req.count}: ${why}`;
        break;
      }
      // допуск по памяти и процессору — перед каждым: запущенные раньше уже входят в оценку
      const why = admit();
      if (why) {
        if (n === 0) throw new BoardError("conflict", `Исполнитель не запущен: ${why}`);
        result.warning = `Запущено ${n} из ${req.count}: ${why}`;
        break;
      }
      const name = freeName(projectId, prefix, taken);
      taken.add(name);
      spawn({ projectId, name, ...(area ? { area } : {}), engine, review, autoMerge, budget, runStart });
      result.started.push(name);
    }
    return result;
  }

  /** Запуск созданного агента на проекте: имя, движок, модель и потолок — его; один живой экземпляр на весь сервис. */
  async function startAgent(projectId: number, req: StartAgent): Promise<StartRunnersResult> {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    const agent = getAgent(db, req.agent_id);
    if (!agent) throw new BoardError("not_found", `Агент ${req.agent_id} не найден`);
    if (!ROLE_RIGHTS[agent.role].launch) {
      throw new BoardError("bad_request", "lead пока не запускается из приложения — появится на этапе 5");
    }
    if (agent.role === "reviewer" && !project.review) {
      throw new BoardError("bad_request", `Проверка в проекте ${project.name} выключена — проверяющему нечего делать`);
    }
    if (!Object.hasOwn(engines, agent.engine)) {
      throw new BoardError("bad_request", `Движка ${agent.engine} агента ${agent.name} нет в сервисе`);
    }
    if (agent.model !== undefined) {
      const model = getModelByKey(db, engineProvider(agent.engine), agent.model);
      if (!model) throw new BoardError("bad_request", `Модели ${agent.model} агента ${agent.name} нет в каталоге`);
      const deny = connectionAllowed(model.connection, agent.engine, agent.model);
      if (deny) throw new BoardError("bad_request", deny);
    }
    const running = [...entries.values()].find((e) => e.alive && e.agentId === agent.id);
    if (running) throw new BoardError("conflict", `Агент ${agent.name} уже запущен (проект ${running.projectId})`);
    if (entries.get(key(projectId, agent.name))?.alive) {
      throw new BoardError("conflict", `Имя ${agent.name} занято живым исполнителем проекта`);
    }
    const why = admit();
    if (why) throw new BoardError("conflict", `Агент ${agent.name} не запущен: ${why}`);

    reap(projectId, 60);
    const runStart = nowSecond();
    const area = req.area || undefined;
    const review = project.review;
    const autoMerge = req.auto_merge ?? project.auto_merge;
    const othersAlive = ofProject(projectId).some((e) => e.alive);
    const result: StartRunnersResult = { started: [agent.name] };
    if (review && agent.role === "worker" && !othersAlive) result.warning = REVIEW_WARNING;
    spawn({
      projectId,
      name: agent.name,
      ...(area ? { area } : {}),
      engine: agent.engine,
      review,
      autoMerge,
      budget: {},
      runStart,
      agent,
    });
    return result;
  }

  return { start, startAgent, startOnly };
}
