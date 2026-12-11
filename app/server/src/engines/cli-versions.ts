import type { DatabaseSync } from "node:sqlite";
import { checkCli, updateCommand } from "./cli-requirements.ts";
import type { CliRequirements } from "./cli-requirements.ts";
import type { EngineAdapter } from "./types.ts";

// Кэш установленных версий CLI движков: probe всех движков при старте и раз в REFRESH_MS, а не на каждый запрос
// «Ждёт меня». Сверка с требованиями моделей — checkCli; нераспознанная версия и неустановленный движок устаревшими
// не считаются.

export const REFRESH_MS = 30 * 60_000;

export interface CliProbe {
  installed: boolean;
  version?: string;
}

export interface CliStatus {
  engine: string;
  installed: string;
  required: string;
  update_command: string | null;
  models: string[];
}

/** Имя адаптера → ключ в cli-requirements.json (адаптер antigravity там записан как agy). */
const REQUIREMENTS_KEY: Record<string, string> = { antigravity: "agy" };

/** Подмена требований (тесты); null — файл cli-requirements.json. */
let requirements: CliRequirements | null = null;
export function useCliRequirements(req: CliRequirements | null): void {
  requirements = req;
}

const cache = new Map<string, CliProbe>();

/** Сброс кэша (после обновления CLI, в тестах): следующая проверка ждёт новый refreshCliVersions. */
export function resetCliVersions(engine?: string): void {
  if (engine === undefined) cache.clear();
  else cache.delete(engine);
}

export function cachedCliVersion(engine: string): CliProbe | undefined {
  return cache.get(engine);
}

/** Probe движков (параллельно); сбой probe одного движка кэш этого движка не меняет. */
export async function refreshCliVersions(engines: Record<string, EngineAdapter>): Promise<void> {
  await Promise.all(
    Object.entries(engines).map(async ([name, adapter]) => {
      if (!adapter.probe) return;
      try {
        const p = await adapter.probe();
        cache.set(name, p.version !== undefined ? { installed: p.installed, version: p.version } : { installed: p.installed });
      } catch {
        /* кэш не меняем */
      }
    }),
  );
}

/** Первый probe сразу и затем раз в intervalMs; возвращает остановку. */
export function startCliVersionCache(
  engines: Record<string, EngineAdapter>,
  intervalMs: number = REFRESH_MS,
): () => void {
  void refreshCliVersions(engines);
  const timer = setInterval(() => void refreshCliVersions(engines), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Модели включённых (не архивных) агентов по движкам: один запрос. */
function modelsByEngine(db: DatabaseSync): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = db
    .prepare("SELECT DISTINCT engine, model FROM agents WHERE archived_at IS NULL AND model IS NOT NULL ORDER BY engine, model")
    .all();
  for (const r of rows) {
    const list = out.get(String(r.engine)) ?? [];
    list.push(String(r.model));
    out.set(String(r.engine), list);
  }
  return out;
}

function statusOf(engine: string, probe: CliProbe | undefined, modelIds: string[]): CliStatus | null {
  if (!probe || !probe.installed || !probe.version) return null;
  const key = REQUIREMENTS_KEY[engine] ?? engine;
  const r = checkCli(key, probe.version, modelIds, ...(requirements ? [requirements] : []));
  if (r.ok) return null;
  return { engine, installed: probe.version, required: r.required, update_command: updateCommand(key, ...(requirements ? [requirements] : [])), models: r.models };
}

/**
 * Устарел ли CLI движка для моделей его включённых агентов; null — подходит, не установлен, версия не
 * распознана или кэша ещё нет. `probe` — свежий результат probe (иначе берётся из кэша).
 */
export function cliStatus(db: DatabaseSync, engine: string, probe?: CliProbe): CliStatus | null {
  const p = probe ?? cache.get(engine);
  if (!p) return null;
  return statusOf(engine, p, modelsByEngine(db).get(engine) ?? []);
}

/** Все устаревшие CLI из кэша; один запрос в БД, и тот только если в кэше есть установленный движок. */
export function outdatedClis(db: DatabaseSync): CliStatus[] {
  const installed = [...cache.entries()].filter(([, p]) => p.installed && p.version);
  if (installed.length === 0) return [];
  const models = modelsByEngine(db);
  const out: CliStatus[] = [];
  for (const [engine, p] of installed.sort(([a], [b]) => a.localeCompare(b))) {
    const s = statusOf(engine, p, models.get(engine) ?? []);
    if (s) out.push(s);
  }
  return out;
}
