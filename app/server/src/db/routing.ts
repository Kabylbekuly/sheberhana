import type { DatabaseSync } from "node:sqlite";
import {
  COMPLEXITY_ORDER,
  DEFAULT_ROUTING,
  EMPTY_PROJECT_ROUTING,
  ProjectRoutingSchema,
  RoutingSettingsSchema,
} from "@sheberhana/shared";
import type { ByArea, EffectiveRouting, ProjectRouting, RoutingSettings } from "@sheberhana/shared";
import { eventKind } from "../core/event-kind.ts";
import type { HistoryRow } from "../routing/escalate.ts";
import { getSetting, setSetting } from "./settings.ts";

const GLOBAL_KEY = "routing";
const projectKey = (projectId: number) => `routing.project.${projectId}`;

function readParsed<T>(raw: string | undefined, parse: (v: unknown) => T | undefined, fallback: T): T {
  if (raw === undefined) return fallback;
  try {
    return parse(JSON.parse(raw)) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Правила областей по умолчанию: документные задачи делает Gemini (движок antigravity, самая сильная модель каталога).
 * Нет движка в сервисе — chooseModel пропускает правило и берёт правило сложности (Claude).
 */
export const DEFAULT_AREA_RULES: ByArea = {
  TEXT: { engine: "antigravity", model: "gemini-4-neon-high" },
  MARKETING: { engine: "antigravity", model: "gemini-4-neon-high" },
};

/** Общие правила сервиса; нет строки, битый JSON или не схема — значения по умолчанию. Умолчания областей — в effectiveRouting/withAreaDefaults. */
export function getRouting(db: DatabaseSync): RoutingSettings {
  return readParsed(
    getSetting(db, GLOBAL_KEY),
    (v) => {
      const r = RoutingSettingsSchema.safeParse(v);
      return r.success ? r.data : undefined;
    },
    DEFAULT_ROUTING,
  );
}

/** Правила областей с умолчаниями под явными: явное правило той же области главнее. */
export function withAreaDefaults(byArea: ByArea | undefined): ByArea {
  return { ...DEFAULT_AREA_RULES, ...(byArea ?? {}) };
}

export function setRouting(db: DatabaseSync, s: RoutingSettings): void {
  setSetting(db, GLOBAL_KEY, JSON.stringify(RoutingSettingsSchema.parse(s)));
}

export function getProjectRouting(db: DatabaseSync, projectId: number): ProjectRouting {
  return readParsed(
    getSetting(db, projectKey(projectId)),
    (v) => {
      const r = ProjectRoutingSchema.safeParse(v);
      return r.success ? r.data : undefined;
    },
    EMPTY_PROJECT_ROUTING,
  );
}

export function setProjectRouting(db: DatabaseSync, projectId: number, p: ProjectRouting): void {
  setSetting(db, projectKey(projectId), JSON.stringify(ProjectRoutingSchema.parse(p)));
}

/** Итоговые правила проекта: по каждому уровню — проект, иначе общее, иначе нет. */
export function effectiveRouting(global: RoutingSettings, project: ProjectRouting): EffectiveRouting {
  const rules = {} as EffectiveRouting["rules"];
  for (const level of COMPLEXITY_ORDER) {
    const own = project.rules[level];
    const shared = global.rules[level];
    rules[level] = own ? { rule: own, from: "project" } : shared ? { rule: shared, from: "global" } : { rule: null, from: "none" };
  }
  const fromProject = project.escalate_after !== null;
  const out: EffectiveRouting = {
    rules,
    escalate_after: fromProject ? project.escalate_after! : global.escalate_after,
    escalate_from: fromProject ? "project" : "global",
  };
  const byArea: NonNullable<EffectiveRouting["by_area"]> = {};
  for (const [k, rule] of Object.entries(withAreaDefaults(global.by_area))) byArea[k] = { rule, from: "global" };
  for (const [k, rule] of Object.entries(project.by_area ?? {})) byArea[k] = { rule, from: "project" };
  if (Object.keys(byArea).length) out.by_area = byArea;
  return out;
}

/** История задачи для повышения модели: записи журнала по порядку, со сведениями о запуске. */
export function routeHistory(db: DatabaseSync, projectId: number, taskId: string): HistoryRow[] {
  const rows = db
    .prepare(
      `SELECT e.id AS event_id, e.kind, e.text, e.who, e.run_id,
              r.role AS run_role, r.complexity AS run_complexity, r.model_source AS run_source
       FROM task_events e LEFT JOIN runs r ON r.id = e.run_id
       WHERE e.project_id = ? AND e.task_id = ?
       ORDER BY e.id`,
    )
    .all(projectId, taskId);
  return rows.map((row) => {
    const text = String(row.text);
    const kind = String(row.kind ?? "");
    return {
      event_id: Number(row.event_id),
      kind: kind === "" ? eventKind(text, String(row.who)) : kind,
      text,
      run_id: row.run_id === null ? null : Number(row.run_id),
      run_role: row.run_role === null ? null : String(row.run_role),
      run_complexity: (row.run_complexity ?? null) as HistoryRow["run_complexity"],
      run_source: (row.run_source ?? null) as HistoryRow["run_source"],
    };
  });
}
