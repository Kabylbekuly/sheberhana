import { useQuery } from "@tanstack/react-query";
import { DocResultSchema } from "@sheberhana/shared";
import type { DocResult } from "@sheberhana/shared";
import { T, request } from "../../api/client.ts";

// Документ документной задачи (TEXT, MARKETING): GET /api/projects/:pid/tasks/:id/document.

export const docKey = (pid: number, id: string) => ["task-document", pid, id] as const;

export const getTaskDocument = (pid: number, id: string): Promise<DocResult> =>
  request(DocResultSchema, "GET", `${T(pid, id)}/document`);

/** Читает документ задачи; `enabled` — только для документной области. */
export function useTaskDocument(pid: number, id: string, enabled: boolean) {
  return useQuery({ queryKey: docKey(pid, id), queryFn: () => getTaskDocument(pid, id), enabled });
}
