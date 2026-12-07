import type { GraphFullEdge, GraphFullNodeKind, GraphHubKind, ProjectGraphFull } from "@sheberhana/shared";
import { t } from "@/i18n";
import type { GraphParams } from "../../api.ts";
import { hubsForKey } from "./model.ts";

// Локальный граф (SPR-42-WEB-GRAPH_LOCAL): окрестность одного узла в графе проекта, как «Local graph» в Obsidian.
// Чистая часть — без React: обход в ширину, отбор «Собрать по», параметры запроса.
// Обход по глубине — по образцу Quartz v4 (`graph.inline.ts`, параметр `depth`, лицензия MIT).

/** Глубина окрестности: сколько шагов по связям от центра. */
export const LOCAL_DEPTHS = [1, 2, 3] as const;
export type LocalDepth = (typeof LOCAL_DEPTHS)[number];
export const DEFAULT_DEPTH: LocalDepth = 1;

/** «Собрать по»: какие связи из базы добавить к ссылкам, дереву страниц и подзадачам. */
export interface LocalGroups {
  /** Зависимости задач (`depends`). */
  deps: boolean;
  /** Версии и вехи дорожной карты. */
  milestones: boolean;
  /** Каталоги, которые трогают задачи. */
  files: boolean;
  /** Идеи и их планы. */
  ideas: boolean;
}

export const GROUP_KEYS = ["deps", "milestones", "files", "ideas"] as const;
export type GroupKey = (typeof GROUP_KEYS)[number];

export const GROUP_LABEL: Record<GroupKey, string> = {
  deps: t("зависимости"),
  milestones: t("вехи"),
  files: t("файлы"),
  ideas: t("идеи"),
};

export const DEFAULT_GROUPS: LocalGroups = { deps: true, milestones: false, files: false, ideas: false };

/** Виды хабов каждой группы. */
const GROUP_HUBS: Record<Exclude<GroupKey, "deps">, readonly GraphHubKind[]> = {
  milestones: ["milestone"],
  files: ["file"],
  ideas: ["idea", "plan"],
};

/** Один запрос на все переключатели: хабы всех групп и зависимости; отбор — на сайте (`pickGroups`). */
export const LOCAL_GRAPH_PARAMS: GraphParams = { hubs: ["idea", "plan", "milestone", "file"], deps: true };

/**
 * Группы, без которых центр не попадёт в граф: у идеи и плана — «идеи», у вехи — «вехи», у каталога — «файлы».
 * Такой переключатель включён и не снимается.
 */
export function lockedGroups(center: string): GroupKey[] {
  const need = new Set<GraphHubKind>(hubsForKey(center));
  return GROUP_KEYS.filter((k) => k !== "deps" && GROUP_HUBS[k].some((h) => need.has(h)));
}

/** Группы с учётом закреплённых для этого центра. */
export function withLocked(groups: LocalGroups, center: string): LocalGroups {
  const next = { ...groups };
  for (const k of lockedGroups(center)) next[k] = true;
  return next;
}

/** Оставить в графе только выбранное в «Собрать по»: хабы выключенных групп и их рёбра уходят, зависимости — по флагу. */
export function pickGroups(g: ProjectGraphFull, groups: LocalGroups): ProjectGraphFull {
  const off = new Set<GraphFullNodeKind>();
  if (!groups.milestones) for (const h of GROUP_HUBS.milestones) off.add(h);
  if (!groups.files) for (const h of GROUP_HUBS.files) off.add(h);
  if (!groups.ideas) for (const h of GROUP_HUBS.ideas) off.add(h);
  const nodes = g.nodes.filter((n) => !off.has(n.kind));
  const keys = new Set(nodes.map((n) => n.key));
  const edges = g.edges.filter((e) => (groups.deps || e.kind !== "depends") && keys.has(e.from) && keys.has(e.to));
  return { nodes, edges };
}

/**
 * Ключи узлов не дальше `depth` шагов от `center`: обход в ширину по рёбрам в обе стороны.
 * Петли и повторные рёбра обход не зацикливают; глубина меньше нуля — как ноль (только центр).
 */
export function reach(edges: readonly Pick<GraphFullEdge, "from" | "to">[], center: string, depth: number): Set<string> {
  const near = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const list = near.get(a);
    if (list) list.push(b);
    else near.set(a, [b]);
  };
  for (const e of edges) {
    if (e.from === e.to) continue;
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const seen = new Set<string>([center]);
  let wave = [center];
  for (let step = 0; step < depth && wave.length > 0; step++) {
    const next: string[] = [];
    for (const key of wave) {
      for (const other of near.get(key) ?? []) {
        if (seen.has(other)) continue;
        seen.add(other);
        next.push(other);
      }
    }
    wave = next;
  }
  return seen;
}

/**
 * Окрестность узла `center` глубины `depth`: узлы не дальше `depth` шагов и все рёбра между ними.
 * Число связей узла пересчитано по вырезанному графу (петли не в счёт). Узла `center` в графе нет — граф пустой.
 */
export function localGraph(g: ProjectGraphFull, center: string, depth: number): ProjectGraphFull {
  if (!g.nodes.some((n) => n.key === center)) return { nodes: [], edges: [] };
  const present = new Set(g.nodes.map((n) => n.key));
  const known = g.edges.filter((e) => present.has(e.from) && present.has(e.to));
  const keep = reach(known, center, depth);
  const edges = known.filter((e) => keep.has(e.from) && keep.has(e.to));
  const degree = new Map<string, number>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  const nodes = g.nodes.filter((n) => keep.has(n.key)).map((n) => ({ ...n, degree: degree.get(n.key) ?? 0 }));
  return { nodes, edges };
}
