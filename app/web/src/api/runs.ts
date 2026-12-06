import {
  FuseResetResultSchema,
  MergeResultSchema,
  ProjectWaitingSchema,
  RunSchema,
  RunnerSchema,
  StartAgentSchema,
  StartRunnersResultSchema,
  StartRunnersSchema,
  StopAllResultSchema,
  UsageSchema,
} from "@sheberhana/shared";
import type { FuseResetResult, MergeResult, ProjectWaiting, Run, Runner, StartRunnersResult, StopAllResult, Usage } from "@sheberhana/shared";
import { P, enc, list, obj, request, requestText, strings } from "./client.ts";
import type { Parser } from "./client.ts";

// --- запуски и исполнители

/** Входные типы схем (с `default` поля необязательны) — то, что сайт отправляет в теле. */
export type StartRunnersInput = (typeof StartRunnersSchema)["_zod"]["input"];
export type StartAgentInput = (typeof StartAgentSchema)["_zod"]["input"];

export type RunWithUsage = { run: Run; usage: Usage | null };
const RunWithUsageParser: Parser<RunWithUsage> = obj<RunWithUsage>({
  run: RunSchema,
  usage: { parse: (x) => (x === null ? null : UsageSchema.parse(x)) },
});

export function listRuns(pid: number, task?: string): Promise<RunWithUsage[]> {
  const q = task ? `?task=${enc(task)}` : "";
  return request(list(RunWithUsageParser), "GET", `${P(pid)}/runs${q}`);
}
export const getRunLog = (pid: number, runId: number): Promise<string> => requestText(`${P(pid)}/runs/${runId}/log`);
export const startRunners = (pid: number, body: StartRunnersInput): Promise<StartRunnersResult> =>
  request(StartRunnersResultSchema, "POST", `${P(pid)}/runners`, body);
export const listRunners = (pid: number): Promise<Runner[]> => request(list(RunnerSchema), "GET", `${P(pid)}/runners`);
export const getRunnerLog = (pid: number, name: string): Promise<{ lines: string[] }> =>
  request(obj<{ lines: string[] }>({ lines: strings }), "GET", `${P(pid)}/runners/${enc(name)}/log`);
export const stopRunners = (pid: number, name?: string): Promise<{ stopped: string[] }> =>
  request(obj<{ stopped: string[] }>({ stopped: strings }), "POST", `${P(pid)}/runners/stop`, name ? { name } : {});
/** «Продолжить» после предохранителя очереди: снять его и снять с паузы его задачи. */
export const resetFuse = (pid: number): Promise<FuseResetResult> =>
  request(FuseResetResultSchema, "POST", `${P(pid)}/fuse/reset`, {});
export const reap = (pid: number, minutes?: number): Promise<{ returned: string[] }> =>
  request(obj<{ returned: string[] }>({ returned: strings }), "POST", `${P(pid)}/reap`, minutes === undefined ? {} : { minutes });
export const merge = (pid: number, id?: string): Promise<MergeResult[]> =>
  request(list(MergeResultSchema), "POST", `${P(pid)}/merge`, id ? { id } : {});

export const startAgent = (pid: number, body: StartAgentInput): Promise<StartRunnersResult> =>
  request(StartRunnersResultSchema, "POST", `${P(pid)}/runners/agent`, body);

/** Исполнители всех проектов. */
export const listAllRunners = (): Promise<Runner[]> => request(list(RunnerSchema), "GET", "/api/runners");
/** Остановить исполнителей во всех проектах. */
export const stopAllRunners = (): Promise<StopAllResult> => request(StopAllResultSchema, "POST", "/api/runners/stop", {});

/**
 * Почему новые задачи проекта не стартуют (по задаче: вид, текст, мешающая задача) и загрузка:
 * исполнители, движки, проверки, память, причина недопуска. Считает сервис, сайт только показывает.
 */
export const getWaiting = (pid: number): Promise<ProjectWaiting> => request(ProjectWaitingSchema, "GET", `${P(pid)}/waiting`);

export const runsKeys = {
  runs: (pid: number, task?: string) => (task === undefined ? (["runs", pid] as const) : (["runs", pid, task] as const)),
  runners: (pid: number) => ["runners", pid] as const,
  allRunners: () => ["runners", "all"] as const,
  /** Под ключом исполнителей проекта: события исполнителей перечитывают и причины ожидания. */
  waiting: (pid: number) => ["runners", pid, "waiting"] as const,
};
