import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_FALLBACK,
  DEFAULT_RELIABILITY_SETTINGS,
  EMPTY_PROJECT_FALLBACK,
  FallbackChainSchema,
  ProjectFallbackSchema,
  ReliabilitySettingsSchema,
} from "@sheberhana/shared";
import type {
  FallbackChain,
  FallbackSource,
  ProjectFallback,
  ReliabilitySettings,
  ReliabilitySettingsInput,
} from "@sheberhana/shared";
import { getSetting, setSetting } from "./settings.ts";

const FALLBACK_KEY = "fallback";
const projectFallbackKey = (projectId: number) => `fallback.project.${projectId}`;
const RELIABILITY_KEY = "engine_reliability";

function readParsed<T>(raw: string | undefined, parse: (v: unknown) => T | undefined, fallback: () => T): T {
  if (raw === undefined) return fallback();
  try {
    return parse(JSON.parse(raw)) ?? fallback();
  } catch {
    return fallback();
  }
}

const cloneDefaultFallback = (): FallbackChain => ({
  links: DEFAULT_FALLBACK.links.map((l) => ({ ...l })),
  retries: DEFAULT_FALLBACK.retries,
});

const cloneEmptyProjectFallback = (): ProjectFallback => ({
  links: EMPTY_PROJECT_FALLBACK.links,
  retries: EMPTY_PROJECT_FALLBACK.retries,
});

const cloneDefaultReliability = (): ReliabilitySettings => ({
  ...DEFAULT_RELIABILITY_SETTINGS,
  overrides: { ...DEFAULT_RELIABILITY_SETTINGS.overrides },
});

/** Общая запасная цепочка сервиса; нет строки, битый JSON или не схема — значение по умолчанию. */
export function getFallback(db: DatabaseSync): FallbackChain {
  return readParsed(
    getSetting(db, FALLBACK_KEY),
    (v) => {
      const r = FallbackChainSchema.safeParse(v);
      return r.success ? r.data : undefined;
    },
    cloneDefaultFallback,
  );
}

export function setFallback(db: DatabaseSync, chain: FallbackChain): void {
  setSetting(db, FALLBACK_KEY, JSON.stringify(FallbackChainSchema.parse(chain)));
}

/** Переопределение запасной цепочки для проекта; нет строки, битый JSON или не схема — пусто (наследовать). */
export function getProjectFallback(db: DatabaseSync, projectId: number): ProjectFallback {
  return readParsed(
    getSetting(db, projectFallbackKey(projectId)),
    (v) => {
      const r = ProjectFallbackSchema.safeParse(v);
      return r.success ? r.data : undefined;
    },
    cloneEmptyProjectFallback,
  );
}

export function setProjectFallback(db: DatabaseSync, projectId: number, project: ProjectFallback): void {
  setSetting(db, projectFallbackKey(projectId), JSON.stringify(ProjectFallbackSchema.parse(project)));
}

/**
 * Итоговая запасная цепочка проекта: `links` и `retries` наследуются по отдельности.
 * `from` = `"project"`, если проект переопределил звенья или повторы, иначе `"global"`.
 */
export function effectiveFallback(
  global: FallbackChain,
  project: ProjectFallback,
): { chain: FallbackChain; from: FallbackSource } {
  const links = (project.links ?? global.links).map((l) => ({ ...l }));
  const retries = project.retries ?? global.retries;
  return {
    chain: { links, retries },
    from: project.links !== null || project.retries !== null ? "project" : "global",
  };
}

/** Настройки оценки надёжности движков; нет строки, битый JSON или не схема — значение по умолчанию. */
export function getReliabilitySettings(db: DatabaseSync): ReliabilitySettings {
  return readParsed(
    getSetting(db, RELIABILITY_KEY),
    (v) => {
      const r = ReliabilitySettingsSchema.safeParse(v);
      return r.success ? r.data : undefined;
    },
    cloneDefaultReliability,
  );
}

export function setReliabilitySettings(db: DatabaseSync, settings: ReliabilitySettingsInput): void {
  setSetting(db, RELIABILITY_KEY, JSON.stringify(ReliabilitySettingsSchema.parse(settings)));
}
