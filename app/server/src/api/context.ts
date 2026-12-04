import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { TelegramChannel } from "../notify/telegram.ts";
import type { OrchestraRunner } from "../orchestra/rounds.ts";
import type { OrchestraResultService } from "../orchestra/result.ts";
import type { Planner } from "../planning/planner.ts";
import type { ExamRunner } from "../routing/exam.ts";
import type { JevEstimator } from "../routing/jev.ts";
import type { AutoStart } from "../runner/autostart.ts";
import type { MachineProbe } from "../runner/capacity.ts";
import type { Launcher } from "../runner/launch.ts";
import type { MergeQueue } from "../runner/merge-queue.ts";
import type { Pool } from "../runner/pool.ts";
import type { Swarm } from "../runner/swarm.ts";
import type { BackupPaths } from "./backup.ts";

/**
 * Всё, что `buildApp` собрал для маршрутов: один объект на все модули `api/*.ts`.
 * Новому модулю нужна новая служба — добавьте необязательное поле сюда и заполните его в app.ts.
 */
export interface ApiContext {
  db: DatabaseSync;
  bus: EventBus;
  token: string;
  version: string;
  engines: Record<string, EngineAdapter>;
  board: Board;
  pool: Pool;
  mergeQueue: MergeQueue;
  autoStart: AutoStart;
  launcher: Launcher;
  swarm: Swarm;
  planner?: Planner | undefined;
  orchestraRunner?: OrchestraRunner | undefined;
  orchestraResult?: OrchestraResultService | undefined;
  telegram?: TelegramChannel | undefined;
  logsDir?: string | undefined;
  plansDir?: string | undefined;
  filesDir?: string | undefined;
  backup?: BackupPaths | undefined;
  /** Экзамены моделей на своих задачах (routing/exam.ts). */
  exams?: ExamRunner | undefined;
  /** Оценка сложности моделью Jev (routing/jev.ts); нет — только формула. */
  jev?: JevEstimator | undefined;
  /** Тот же app, но внутренние inject-запросы пишутся в журнал с actor = "mcp" (audit.mcpApp). */
  mcpApp?: FastifyInstance | undefined;
  /** Показания машины (рабочий сервис — osProbe); нет — маршруты берут osProbe сами. */
  machine?: MachineProbe | undefined;
}

/** Модуль маршрутов: файл `api/<имя>.ts` с экспортом `register`; app.ts подключает его сам. */
export interface ApiModule {
  register(app: FastifyInstance, ctx: ApiContext): void;
}
