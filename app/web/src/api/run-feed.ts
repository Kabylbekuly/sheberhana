import { RunFeedSchema } from "@sheberhana/shared";
import type { RunFeed } from "@sheberhana/shared";
import { P, request } from "./client.ts";

/** Лента запуска: лог, разобранный сервисом в шаги «подумал / прочитал / изменил / запустил / итог». */
export const getRunFeed = (pid: number, runId: number): Promise<RunFeed> =>
  request(RunFeedSchema, "GET", `${P(pid)}/runs/${runId}/feed`);
