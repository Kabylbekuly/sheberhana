import { COMPLEXITY_LABEL, MODEL_PRECEDENCE } from "@sheberhana/shared";
import type { ByArea, Complexity, Model, ModelSource, RoutingRule, RoutingRules } from "@sheberhana/shared";

/** Уровень модели каталога по сложности (как LEVEL_TIER в runner/pick-agent.ts). */
const TIER_BY_LEVEL = { easy: "cheap", normal: "mid", hard: "strong" } as const;
/** Запись каталога, нужная для выбора. */
export type CatalogModel = Pick<Model, "provider" | "model_id" | "tier" | "price_input" | "price_output"> & { engine?: string | undefined };

/** Всё, из чего выбирается движок и модель запуска. */
export interface ChoiceInput {
  task: { engine?: string; model?: string };
  agent?: { engine: string; model?: string };
  /** Движок исполнителя без агента (`opts.engine`). */
  runnerEngine: string;
  /** Сложность задачи (или normal, если не задана). */
  base: Complexity;
  /** Уровень после повышения. */
  level: Complexity;
  project: RoutingRules;
  global: RoutingRules;
  /** Область задачи (`area`); без неё правила областей не смотрятся. */
  area?: string | undefined;
  /** Правила областей проекта и общие (ключи в верхнем регистре); нет — как пустые. */
  projectByArea?: ByArea | undefined;
  globalByArea?: ByArea | undefined;
  /** Каталог моделей: при смене движка из него берётся модель движка запуска по уровню (`tier`). Нет — как раньше. */
  catalog?: CatalogModel[] | undefined;
}

/** Выбранные движок и модель с источником и причиной по-русски. */
export interface ModelChoice {
  engine: string;
  /** Нет — модель движка по умолчанию. */
  model?: string;
  source: ModelSource;
  /** Уровень сложности — только у правил. */
  level?: Complexity;
  reason: string;
}

const RULE_NAME = { project_rule: "правило проекта", global_rule: "общее правило" } as const;

/**
 * Движок и модель запуска. Движок: агента, иначе задачи, иначе исполнителя.
 * Модель — первый найденный источник по `MODEL_PRECEDENCE`: агент → задача (только для своего движка
 * или claude, как `taskEngine`/`agentEngine`) → область в проекте → область общая → сложность в проекте →
 * сложность общая → модель движка по умолчанию.
 * Правило с другим движком пропускается: движок запуска оно не меняет.
 * Уровень повышен после возвратов — правила областей не применяются, работают правила сложности.
 */
export function chooseModel(i: ChoiceInput): ModelChoice {
  const engine = i.agent ? i.agent.engine : i.task.engine || i.runnerEngine;
  const label = COMPLEXITY_LABEL[i.level];
  const isRaised = i.level !== i.base;
  const area = i.area?.trim().toUpperCase() || undefined;
  const areaRules = area
    ? ([["проект", i.projectByArea?.[area]], ["общее", i.globalByArea?.[area]]] as const).filter(
        (x): x is readonly ["проект" | "общее", RoutingRule] => x[1] !== undefined,
      )
    : [];
  const areaNote = isRaised && areaRules.length ? `; правило области ${area} не применено` : "";
  const raised = isRaised ? ` (повышено с «${COMPLEXITY_LABEL[i.base]}»${areaNote})` : "";
  const skipped: string[] = [];

  function byArea(from: "проект" | "общее"): ModelChoice | null {
    if (isRaised) return null;
    const r = areaRules.find((x) => x[0] === from)?.[1];
    if (!r) return null;
    if (r.engine !== engine) {
      skipped.push(`правило области ${area} (${from}) для ${r.engine} пропущено: движок запуска ${engine}`);
      return null;
    }
    return {
      engine,
      model: r.model,
      source: from === "проект" ? "project_rule" : "global_rule",
      // уровень нужен, чтобы запуск попал в серию неудач escalate (по runs.complexity)
      level: i.level,
      reason: `правило области ${area} (${from}): ${r.model}`,
    };
  }

  /** Модель движка запуска из каталога по уровню; для easy и вообще — самая дешёвая из подходящих. */
  function fromCatalog(): ModelChoice | null {
    if (!skipped.length || !i.catalog) return null;
    const tier = TIER_BY_LEVEL[i.level];
    const fit = i.catalog
      .filter((m) => (m.engine ?? m.provider) === engine && m.tier === tier)
      .sort((a, b) => a.price_input + a.price_output - (b.price_input + b.price_output) || a.model_id.localeCompare(b.model_id));
    const m = fit[0];
    if (!m) return null;
    return {
      engine,
      model: m.model_id,
      source: "engine_default",
      level: i.level,
      reason: `правило уровня «${label}» для ${engine}: модель класса ${tier} из каталога → ${m.model_id} (${skipped.join("; ")})${raised}`,
    };
  }

  const pick: Record<ModelSource, () => ModelChoice | null> = {
    agent: () => (i.agent?.model ? { engine, model: i.agent.model, source: "agent", reason: `модель агента: ${i.agent.model}` } : null),
    task: () => {
      const own = i.task.engine ? i.task.engine === engine : engine === "claude";
      return i.task.model && own ? { engine, model: i.task.model, source: "task", reason: `модель задачи: ${i.task.model}` } : null;
    },
    project_rule: () => rule("project_rule", i.project),
    global_rule: () => rule("global_rule", i.global),
    engine_default: () =>
      fromCatalog() ?? {
        engine,
        source: "engine_default",
        reason: `модель движка ${engine} по умолчанию: ${skipped.length ? skipped.join("; ") : `нет правила для уровня «${label}»`}${raised}`,
      },
  };

  function rule(source: "project_rule" | "global_rule", rules: RoutingRules): ModelChoice | null {
    const r = rules[i.level];
    if (!r) return null;
    if (r.engine !== engine) {
      skipped.push(`${RULE_NAME[source]} для ${r.engine} пропущено: движок запуска ${engine}`);
      return null;
    }
    const note = skipped.length ? ` (${skipped.join("; ")})` : "";
    return { engine, model: r.model, source, level: i.level, reason: `${RULE_NAME[source]}: ${label} → ${r.model}${raised}${note}` };
  }

  for (const source of MODEL_PRECEDENCE) {
    if (source === "project_rule") {
      const a = byArea("проект") ?? byArea("общее");
      if (a) return a;
    }
    const c = pick[source]();
    if (c) return c;
  }
  return pick.engine_default() as ModelChoice;
}

/** Строка в журнал: `модель: <движок> <модель | по умолчанию> — <причина>`. */
export function choiceLine(c: ModelChoice): string {
  return `модель: ${c.engine} ${c.model ?? "по умолчанию"} — ${c.reason}`;
}
