import { RunSearchResultSchema } from "@sheberhana/shared";
import type { RunSearchKind, RunSearchResult } from "@sheberhana/shared";
import { enc, request } from "../../api/client.ts";

export const RUN_SEARCH_LIMIT = 30;

/** Поиск по прошлым запускам и задачам проекта. */
export const searchRuns = (pid: number, q: string, kind?: RunSearchKind): Promise<RunSearchResult> =>
  request(
    RunSearchResultSchema,
    "GET",
    `/api/projects/${pid}/search/runs?q=${enc(q)}&limit=${RUN_SEARCH_LIMIT}${kind ? `&kind=${kind}` : ""}`,
  );

export const runSearchKey = (pid: number, q: string, kind: RunSearchKind | null) =>
  ["run-search", pid, q, kind] as const;
