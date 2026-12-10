import { unavailableProcessMemory } from "@sheberhana/shared";
import type { ProcessKind, ProcessMemorySnapshot } from "@sheberhana/shared";

/**
 * Реестр процессов и общий снимок памяти. Только память сервиса, без БД.
 *
 * registerProcess(owner, rootPid) → release (идемпотентный).
 * listRegistrations() → ProcessRegistration[] (с поколением).
 * readSnapshot() / publishSnapshot(s).
 * Повторная регистрация того же PID заменяет запись новым поколением;
 * release старого поколения её не удаляет.
 */
export interface ProcessOwner {
  kind: ProcessKind;
  key: string;
  name: string;
  project_id?: number | null;
  runner?: string | null;
  run_id?: number | null;
  task_id?: string | null;
}

export interface ProcessRegistration {
  owner: ProcessOwner;
  rootPid: number;
  generation: number;
}

const registry = new Map<number, ProcessRegistration>();
let generation = 0;
let snapshot: ProcessMemorySnapshot = unavailableProcessMemory();

export function registerProcess(owner: ProcessOwner, rootPid: number): () => void {
  if (!Number.isInteger(rootPid) || rootPid <= 0) throw new Error(`bad pid: ${rootPid}`);
  const reg: ProcessRegistration = { owner: { ...owner }, rootPid, generation: ++generation };
  registry.set(rootPid, reg);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (registry.get(rootPid) === reg) registry.delete(rootPid);
  };
}

export function listRegistrations(): ProcessRegistration[] {
  return [...registry.values()].map((r) => ({ ...r, owner: { ...r.owner } }));
}

export function readSnapshot(): ProcessMemorySnapshot {
  return snapshot;
}

export function publishSnapshot(next: ProcessMemorySnapshot): void {
  snapshot = next;
}

/** Только для тестов. */
export function resetMemoryRuntime(): void {
  registry.clear();
  generation = 0;
  snapshot = unavailableProcessMemory();
}
