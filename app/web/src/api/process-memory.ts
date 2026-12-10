import { ProcessMemorySnapshotSchema } from "@sheberhana/shared";
import type { ProcessMemorySnapshot } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- память процессов исполнителей, проверок и чужих программ

export const getProcessMemory = (): Promise<ProcessMemorySnapshot> =>
  request(ProcessMemorySnapshotSchema, "GET", "/api/engines/process-memory");

export const processMemoryKeys = {
  /** Один общий ключ: карточки исполнителей и сводка машины делят запрос и опрос. */
  snapshot: () => ["engines", "process-memory"] as const,
};
