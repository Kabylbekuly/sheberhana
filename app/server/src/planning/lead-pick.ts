import type { DatabaseSync } from "node:sqlite";
import { failRuleOf, reliabilityKey } from "@sheberhana/shared";
import type { Agent } from "@sheberhana/shared";
import { getReliabilitySettings } from "../db/fallback.ts";
import { failRuleNote, failRuleStats } from "../routing/fail-rule.ts";

// Выбор техлида и движка плана с учётом правила сбоев: пара «движок + модель» выше порога не получает планы.

/** Проверка пары: строка-причина, если пара отключена правилом; null — пара годится (или правило выключено). */
export function failGate(db: DatabaseSync): (engine: string, model?: string | null) => string | null {
  const rule = failRuleOf(getReliabilitySettings(db));
  const stats = rule.enabled ? failRuleStats(db, rule) : new Map();
  return (engine, model) => {
    const s = stats.get(reliabilityKey(engine, model));
    return s?.off ? failRuleNote(engine, model, s, rule.max_failure_share) : null;
  };
}

export interface LeadPick {
  agent?: Agent | undefined;
  /** Пары, пропущенные правилом (строки failRuleNote). */
  skipped: string[];
}

/** Первый по id техлид, чья пара не отключена правилом; все отключены — без агента. */
export function pickLeadAgent(db: DatabaseSync, agents: Agent[]): LeadPick {
  const gate = failGate(db);
  const skipped: string[] = [];
  for (const agent of [...agents].sort((a, b) => a.id - b.id)) {
    const note = gate(agent.engine, agent.model);
    if (note === null) return { agent, skipped };
    skipped.push(note);
  }
  return { skipped };
}

/** Движок без агента: выбранный, иначе claude, затем остальные; все отключены — выбранный как есть. */
export function pickFreeEngine(
  db: DatabaseSync,
  engines: string[],
  picked: string,
  modelOf: (engine: string) => string | undefined,
): { engine: string; skipped: string[] } {
  const gate = failGate(db);
  const order = [picked, ...["claude", ...engines].filter((e) => e !== picked && engines.includes(e))];
  const skipped: string[] = [];
  for (const engine of [...new Set(order)]) {
    const note = gate(engine, modelOf(engine));
    if (note === null) return { engine, skipped };
    skipped.push(note);
  }
  return { engine: picked, skipped };
}

/** Дописать к причине выбора модели строку о пропущенных парах. */
export function withSkipped(reason: string, skipped: string[]): string {
  return skipped.length === 0 ? reason : `${reason}; пропущены из-за сбоев: ${skipped.join("; ")}`;
}
