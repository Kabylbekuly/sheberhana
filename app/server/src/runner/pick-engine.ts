import type { DatabaseSync } from "node:sqlite";
import { engineProvider } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { engineLimitShare } from "../db/quota.ts";
import { getEngineConcurrency } from "../db/settings.ts";
import { engineSessions } from "./capacity.ts";
import type { EngineAdapter } from "../engines/types.ts";
import type { PickCandidate } from "./pick-agent.ts";

/**
 * Загрузка движка для выбора агента, 0..1: занятые сессии из предела engine_concurrency (без `own` — сессий, уже
 * занятых под эту задачу) или самая загруженная доля окна лимита по последнему снимку (ещё не сброшенного окна) —
 * что больше. Нет предела и снимков — 0.
 */
export function engineLoadShare(db: DatabaseSync, engine: string, own = 0, now = nowSecond()): number {
  const max = getEngineConcurrency(db, engine);
  const sessions = max === undefined ? 0 : Math.max(0, engineSessions(engine) - own) / max;
  return Math.min(1, Math.max(sessions, engineLimitShare(db, engine, now)));
}

/**
 * Установлен ли движок: есть в сервисе и probe не сказал «нет» (без probe — установлен).
 * Ответ probe запоминается в `cache` — на время жизни исполнителя.
 */
export async function engineInstalled(
  engines: Record<string, EngineAdapter>,
  engine: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const known = cache.get(engine);
  if (known !== undefined) return known;
  const adapter = Object.hasOwn(engines, engine) ? engines[engine] : undefined;
  let ok = adapter !== undefined;
  if (adapter?.probe) {
    try {
      ok = (await adapter.probe()).installed;
    } catch {
      ok = false;
    }
  }
  cache.set(engine, ok);
  return ok;
}

// --- повтор на другом движке

/** Заметка журнала о повторе: по её началу видно, что повтор уже был. */
export const RETRY_NOTE_PREFIX = "повтор на ";

/**
 * Движки-кандидаты для повтора: сначала движки агентов-исполнителей (в порядке id), затем остальные движки сервиса;
 * без повторов, без движка `current` и только те, что есть в сервисе.
 */
export function retryEngineOrder(current: string, engines: string[], candidates: PickCandidate[]): string[] {
  const fromAgents = candidates
    .filter((c) => c.agent.role === "worker")
    .sort((a, b) => a.agent.id - b.agent.id)
    .map((c) => c.agent.engine);
  return [...new Set([...fromAgents, ...engines])].filter((e) => e !== current && engines.includes(e));
}

/** Есть ли модель `modelId` у движка `engine` в каталоге моделей (по движку или по поставщику движка). */
export function engineHasModel(models: { model_id: string; engine?: string; provider: string }[], engine: string, modelId: string): boolean {
  return models.some((m) => m.model_id === modelId && (m.engine === engine || m.provider === engineProvider(engine)));
}

/** Первый движок из порядка, который `usable` признал годным (установлен, без лимита, отвечает на ping); нет — null. */
export async function firstUsableEngine(order: string[], usable: (engine: string) => Promise<boolean>): Promise<string | null> {
  for (const e of order) {
    if (await usable(e)) return e;
  }
  return null;
}
