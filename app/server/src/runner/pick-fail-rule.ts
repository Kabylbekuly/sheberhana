import type { DatabaseSync } from "node:sqlite";
import { FAIL_RULE_PROBE_HOURS, failRuleOf, reliabilityKey } from "@sheberhana/shared";
import type { FailRuleSettings, FallbackLink } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { getReliabilitySettings } from "../db/fallback.ts";
import type { ModelChoice } from "../routing/choose.ts";
import { failRuleNote, failRuleStats } from "../routing/fail-rule.ts";
import type { FailRuleRow } from "../routing/fail-rule.ts";
import { areaRole, pickMemos } from "./pick-agent.ts";
import type { PickCandidate, PickInput, PickResult } from "./pick-agent.ts";

// Правило сбоев в выборе исполнителя: пара «движок + модель», отключённая правилом (routing/fail-rule.ts), не получает
// задачи кода — ни при выборе агента (rotate, role), ни по правилам сложности, ни в запасной цепочке. Раз в сутки
// ей даётся одна лёгкая пробная задача. Выбор владельца (модель или движок задачи, свой агент исполнителя) главнее.

/** Пара, на которую уходит задача, когда пара правил сложности отключена (ответ владельца к плану № 76, 12.12.2026). */
export const FAIL_RULE_SAFE = { engine: "claude", model: "claude-sonnet-5-5" } as const;

/** Сколько живёт посчитанное состояние правила, пока база не менялась (выбор задачи зовёт его на каждую задачу). */
const CACHE_MS = 60_000;

interface RuleState {
  rule: FailRuleSettings;
  stats: Map<string, FailRuleRow>;
}
const cache = new WeakMap<DatabaseSync, { sig: string; at: number; state: RuleState }>();

/**
 * Состояние правила. Без `now` — из памяти процесса, пока не изменились настройки, запуски и журнал задач
 * (и не дольше CACHE_MS); с `now` — всегда считается заново. Ошибка чтения базы не глотается: выбор откажет.
 */
function ruleState(db: DatabaseSync, now?: Date): RuleState {
  const rule = failRuleOf(getReliabilitySettings(db));
  if (!rule.enabled) return { rule, stats: new Map() };
  if (now) return { rule, stats: failRuleStats(db, rule, nowSecond(now)) };
  const runs = db.prepare("SELECT COUNT(*) AS n, MAX(id) AS last, COUNT(finished) AS done FROM runs").get();
  const events = db.prepare("SELECT MAX(id) AS last FROM task_events").get();
  const sig = JSON.stringify([rule, getReliabilitySettings(db).overrides, runs, events]);
  const hit = cache.get(db);
  const at = Date.now();
  if (hit && hit.sig === sig && at - hit.at < CACHE_MS) return hit.state;
  const state = { rule, stats: failRuleStats(db, rule) };
  cache.set(db, { sig, at, state });
  return state;
}

/** Строка failRuleNote без слова «пропущена» — для случаев, когда пара всё же взята. */
const shareOf = (note: string): string => note.replace(" пропущена:", ":");

/**
 * Проверка пары: строка failRuleNote, если пара отключена правилом; null — годится. Движок без модели отключён,
 * если отключена его пара `engine/` или все его пары с запусками за окно (тогда строка — первой из них).
 */
export function failGate(db: DatabaseSync, now?: Date): (engine: string, model?: string | null) => string | null {
  const { rule, stats } = ruleState(db, now);
  const note = (key: string): string | null => {
    const s = stats.get(key);
    if (!s?.off) return null;
    const [engine, model] = [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];
    return failRuleNote(engine, model, s, rule.max_failure_share);
  };
  return (engine, model) => {
    const own = note(reliabilityKey(engine, model));
    if (own || model?.trim()) return own;
    const pairs = [...stats.keys()].filter((k) => k.startsWith(`${engine}/`) && stats.get(k)!.runs > 0);
    return pairs.length > 0 && pairs.every((k) => stats.get(k)!.off) ? note(pairs[0]!) : null;
  };
}

/**
 * Пометки правила у кандидатов: `rule_off` — строка failRuleNote у отключённых пар, `probe_due` — паре пора дать
 * пробную задачу. Проба снимается, если в памяти выборов за FAIL_RULE_PROBE_HOURS уже есть выбор агента той же пары
 * (его запуск ещё не записан в runs). Правило выключено — кандидаты без пометок.
 */
export function markFailRule(db: DatabaseSync, cands: PickCandidate[], now?: Date): PickCandidate[] {
  const { rule, stats } = ruleState(db, now);
  if (stats.size === 0) return cands;
  const key = (c: PickCandidate): string => reliabilityKey(c.agent.engine, c.agent.model);
  const since = (now?.getTime() ?? Date.now()) - FAIL_RULE_PROBE_HOURS * 3600_000;
  const recent = new Set(pickMemos(db, "worker").filter((m) => m.ms >= since).map((m) => m.agent_id));
  const probed = new Set(cands.filter((c) => recent.has(c.agent.id)).map(key));
  for (const c of cands) {
    const s = stats.get(key(c));
    if (!s?.off) continue;
    c.rule_off = failRuleNote(c.agent.engine, c.agent.model, s, rule.max_failure_share);
    if (s.probe_due && !probed.has(key(c))) c.probe_due = true;
  }
  return cands;
}

/**
 * Выбор агента с правилом сбоев поверх выбора по режиму `core`. Только для исполнителя (проверяющий — без изменений):
 * - модель или движок задачи — выбор владельца: правило не применяется, к причине дописывается доля сбоев пары;
 * - лёгкая задача (исходная сложность easy) и отключённая пара, которой пора дать пробу, — берётся она;
 * - иначе отключённые пары убираются из кандидатов; остались только они — без агента.
 * Строка правила — в `rule` итога (уходит в runs.model_reason).
 */
export function pickWithFailRule(i: PickInput, core: (i: PickInput) => PickResult): PickResult {
  if (i.kind !== "worker" || (i.project.agent_pick ?? "off") === "off") return core(i);
  const role = areaRole(i.project.area_roles, i.task.area);
  const inPool = (c: PickCandidate): boolean => c.role_key === role && c.agent.role === "worker";
  const off = i.agents.filter((c) => inPool(c) && c.rule_off);
  if (off.length === 0) return core(i);
  const withRule = (r: PickResult, rule: string): PickResult => ({ ...r, reason: `${r.reason}; ${rule}`, rule });
  if (i.task.model || i.task.engine) {
    const r = core(i);
    const note = r.agent?.rule_off;
    return note ? withRule(r, `выбор владельца, правило сбоев не применено: ${shareOf(note)}`) : r;
  }
  if (i.ruled.base === "easy") {
    const due = off.filter((c) => c.probe_due);
    const r = due.length > 0 ? core({ ...i, agents: due }) : null;
    if (r?.agent) return withRule(r, `пробная задача раз в сутки: ${shareOf(r.agent.rule_off!)}`);
  }
  const rule = `пропущены из-за сбоев: ${[...new Set(off.map((c) => c.rule_off!))].join("; ")}`;
  const rest = i.agents.filter((c) => !off.includes(c));
  if (!rest.some(inPool)) {
    return { agent: null, reason: `по роли ${role}: все агенты роли — на парах, отключённых правилом сбоев; ${rule}`, rule };
  }
  return withRule(core({ ...i, agents: rest }), rule);
}

/**
 * Модель по правилам сложности с учётом правила сбоев: пара правил (или движка по умолчанию) отключена — запуск
 * уходит на FAIL_RULE_SAFE, причина дописывается. Выбор владельца (модель задачи, агент) не меняется; задача на
 * проверке — тоже (правило — про задачи кода). Запасной пары в сервисе нет или отключена она сама — пара остаётся.
 */
export function failSafeChoice(
  db: DatabaseSync,
  choice: ModelChoice,
  taskStatus: string,
  hasEngine: (engine: string) => boolean = () => true,
): ModelChoice {
  if (choice.source === "task" || choice.source === "agent" || taskStatus === "review") return choice;
  const gate = failGate(db);
  const note = gate(choice.engine, choice.model);
  if (!note) return choice;
  const safe = FAIL_RULE_SAFE;
  const same = choice.engine === safe.engine && choice.model === safe.model;
  if (same || !hasEngine(safe.engine) || gate(safe.engine, safe.model)) {
    return { ...choice, reason: `${choice.reason}; ${shareOf(note)} — другой пары нет, запуск на ней` };
  }
  return { ...choice, engine: safe.engine, model: safe.model, reason: `${choice.reason}; ${note} — запуск на ${safe.engine} ${safe.model}` };
}

/** Звенья запасной цепочки без пар, отключённых правилом; отключены все — цепочка как есть. */
export function dropFailingLinks(db: DatabaseSync, links: FallbackLink[]): FallbackLink[] {
  const gate = failGate(db);
  const good = links.filter((l) => gate(l.engine, l.model) === null);
  return good.length > 0 ? good : links;
}
