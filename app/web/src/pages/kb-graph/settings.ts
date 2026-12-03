import { GRAPH_HUB_KINDS, TaskStatusSchema } from "@sheberhana/shared";
import type {
  GraphFullNodeKind,
  GraphHubKind,
  GraphNodeKind,
  ProjectGraphFull as ProjectGraph,
} from "@sheberhana/shared";
import type { GraphParams } from "../../api/kb.ts";
import { DEFAULT_DISPLAY, DEFAULT_FORCES, isToken, type DisplaySettings, type ForceSettings } from "./engine.ts";
import { isHub } from "./model.ts";
import {
  buildVocab,
  matchNode,
  parseQuery,
  queryHubs,
  quoteValue,
  type ParsedQuery,
  type QueryContext,
} from "./query.ts";

// Настройки вида графа: фильтры, «Собрать по», группы-цвета, отображение, силы — и сохранённые виды.
// Чистые функции; `localStorage` трогают только `loadStore` и `saveStore`.

/** По чему собрать граф. Переключатели независимы. */
export const COLLECT_KEYS = ["tasks", "ideas", "milestones", "sprints", "areas", "files", "knowledge"] as const;
export type CollectKey = (typeof COLLECT_KEYS)[number];

export const COLLECT_LABEL: Record<CollectKey, string> = {
  tasks: "Задачи",
  ideas: "Идеи",
  milestones: "Вехи",
  sprints: "Спринты",
  areas: "Области",
  files: "Файлы",
  knowledge: "Знания",
};

export const COLLECT_HINT: Record<CollectKey, string> = {
  tasks: "зависимости задач, стрелка — от кого зависит",
  ideas: "идея → план → задачи",
  milestones: "версия → веха → задачи",
  sprints: "задачи вокруг своего спринта",
  areas: "задачи вокруг своей области",
  files: "каталоги из scope: где задачи бьют в одни файлы",
  knowledge: "страницы и ссылки [[…]]",
};

const COLLECT_HUBS: Record<CollectKey, GraphHubKind[]> = {
  tasks: [],
  ideas: ["idea", "plan"],
  milestones: ["milestone"],
  sprints: ["sprint"],
  areas: ["area"],
  files: ["file"],
  knowledge: [],
};

/** Готовый набор групп: правила строятся по графу (статусы, области, вехи проекта). */
export type GroupPreset = "status" | "area" | "milestone";

export const GROUP_PRESET_LABEL: Record<GroupPreset, string> = {
  status: "По статусу",
  area: "По области",
  milestone: "По вехе",
};

/** Правило группы: узлы, подходящие под запрос, красятся цветом темы `color` (имя переменной без `--color-`). */
export interface GroupRule {
  query: string;
  color: string;
}

export interface GroupSettings {
  /** Готовый набор; `null` — свои правила из `rules`. */
  preset: GroupPreset | null;
  rules: GroupRule[];
}

/** Цвета темы для групп, по кругу. Бледные (черновик, архив) — в конце: на фоне им нужна обводка. */
export const GROUP_COLORS: readonly string[] = [
  "primary",
  "success",
  "warning",
  "status-review",
  "destructive",
  "info",
  "signal",
  "status-new",
  "status-draft",
  "status-old",
];

export const COLOR_LABEL: Record<string, string> = {
  primary: "синий",
  success: "зелёный",
  warning: "оранжевый",
  "status-review": "фиолетовый",
  destructive: "красный",
  info: "голубой",
  signal: "жёлтый",
  "status-new": "серо-синий",
  "status-draft": "серый",
  "status-old": "бледный",
  "status-work": "синий (в работе)",
  "status-hold": "красный (пауза)",
  "status-done": "зелёный (готово)",
};

export interface GraphSettings {
  /** Строка-запрос фильтра. */
  query: string;
  /** Показывать узлы без связей. */
  orphans: boolean;
  /** Показывать влитые задачи. */
  merged: boolean;
  /** Показывать пустые ссылки (в «Знаниях»). */
  ghosts: boolean;
  collect: CollectKey[];
  groups: GroupSettings;
  display: DisplaySettings;
  forces: ForceSettings;
}

export const DEFAULT_SETTINGS: GraphSettings = {
  query: "",
  orphans: false,
  merged: true,
  ghosts: true,
  collect: ["knowledge"],
  groups: { preset: "status", rules: [] },
  display: DEFAULT_DISPLAY,
  forces: DEFAULT_FORCES,
};

// --- «Собрать по» → запрос к API

/** Хабы, которые показываются на графе при таком выборе «Собрать по». */
export function collectHubs(collect: readonly CollectKey[]): GraphHubKind[] {
  const on = new Set(collect.flatMap((c) => COLLECT_HUBS[c]));
  return GRAPH_HUB_KINDS.filter((h) => on.has(h));
}

/** Запросы всех правил групп, разобранные. */
export function ruleQueries(rules: readonly GroupRule[]): ParsedQuery[] {
  return rules.map((r) => parseQuery(r.query));
}

/**
 * Параметры `getGraph` для настроек; `null` — ничего не выбрано, запрос не нужен.
 * Задачи нужны любой сборке; страницы, агенты и призраки — только «Знаниям». Хабы — выбранные и те,
 * без которых не проверить запрос или правила групп (`веха:` — вехи, `путь:` — каталоги).
 */
export function graphParams(s: GraphSettings, extraHubs: readonly GraphHubKind[] = []): GraphParams | null {
  if (s.collect.length === 0) return null;
  const knowledge = s.collect.includes("knowledge");
  const kinds: GraphNodeKind[] = knowledge ? ["page", "task", "agent"] : ["task"];
  if (knowledge && s.ghosts) kinds.push("ghost");
  const want = new Set<GraphHubKind>([...collectHubs(s.collect), ...extraHubs]);
  const params: GraphParams = { kinds, orphans: s.orphans };
  const hubs = GRAPH_HUB_KINDS.filter((h) => want.has(h));
  if (hubs.length > 0) params.hubs = hubs;
  if (s.collect.includes("tasks")) params.deps = true;
  return params;
}

/** Хабы, нужные только для проверки условий: фильтру и правилам групп. */
export function neededHubs(s: GraphSettings): GraphHubKind[] {
  const hubs = new Set<GraphHubKind>(queryHubs(parseQuery(s.query)));
  if (s.groups.preset === "milestone") hubs.add("milestone");
  if (s.groups.preset === null) for (const q of ruleQueries(s.groups.rules)) for (const h of queryHubs(q)) hubs.add(h);
  return GRAPH_HUB_KINDS.filter((h) => hubs.has(h));
}

// --- что показать

export interface VisibleOptions {
  query: ParsedQuery;
  ctx: QueryContext;
  /** Хабы, которые рисуются; остальные загружены только ради условий и на граф не попадают. */
  hubs: readonly GraphHubKind[];
  merged: boolean;
  orphans: boolean;
}

function withDegrees(nodes: ProjectGraph["nodes"], edges: ProjectGraph["edges"]): ProjectGraph["nodes"] {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  return nodes.map((n) => {
    const d = degree.get(n.key) ?? 0;
    return d === n.degree ? n : { ...n, degree: d };
  });
}

/**
 * Отбор на стороне сайта. Сначала состав: лишние хабы и влитые задачи убираются, узлы, оставшиеся без связей, —
 * тоже (если не включены «несвязанные»). Потом запрос: узел остаётся, если подходит; хаб, к которому условие
 * не относится, — если под ним остался подходящий узел. Число связей пересчитывается по тому, что видно.
 */
export function visibleGraph(g: ProjectGraph, o: VisibleOptions): ProjectGraph {
  const shownHubs = new Set<GraphFullNodeKind>(o.hubs);
  let nodes = g.nodes.filter((n) => {
    if (isHub(n.kind)) return shownHubs.has(n.kind);
    if (!o.merged && n.kind === "task" && n.merged) return false;
    return true;
  });
  const between = (list: ProjectGraph["nodes"]) => {
    const keys = new Set(list.map((n) => n.key));
    return g.edges.filter((e) => e.from !== e.to && keys.has(e.from) && keys.has(e.to));
  };
  let edges = between(nodes);
  if (nodes.length !== g.nodes.length) {
    nodes = withDegrees(nodes, edges);
    if (!o.orphans) {
      nodes = nodes.filter((n) => n.degree > 0);
      edges = between(nodes);
    }
  }
  if (o.query.terms.length === 0) return { nodes: withDegrees(nodes, edges), edges };

  const kept = new Set<string>();
  const pending = new Set<string>();
  for (const n of nodes) {
    const m = matchNode(n, o.query, o.ctx);
    if (m === "yes") kept.add(n.key);
    else if (m === "maybe") pending.add(n.key);
  }
  // Хаб «под вопросом» остаётся рядом с подошедшим узлом, а дальше — только вверх по цепочке
  // (версия ← веха ← задача, идея ← план ← задача): веха не остаётся из-за одной лишь своей версии.
  const solid = new Set(kept);
  for (let changed = true; changed && pending.size > 0; ) {
    changed = false;
    for (const e of edges) {
      for (const [a, b] of [
        [e.from, e.to],
        [e.to, e.from],
      ] as const) {
        if (pending.has(a) && kept.has(b) && (solid.has(b) || a === e.from)) {
          pending.delete(a);
          kept.add(a);
          changed = true;
        }
      }
    }
  }
  const left = nodes.filter((n) => kept.has(n.key));
  const leftEdges = between(left);
  return { nodes: withDegrees(left, leftEdges), edges: leftEdges };
}

// --- группы

/** Правила готового набора по тому, что есть в графе. */
export function presetRules(preset: GroupPreset, graph: ProjectGraph): GroupRule[] {
  const color = (i: number) => GROUP_COLORS[i % GROUP_COLORS.length]!;
  if (preset === "status") return TaskStatusSchema.options.map((s) => ({ query: `статус:${s}`, color: `status-${s}` }));
  if (preset === "area") return buildVocab(graph).areas.map((a, i) => ({ query: `область:${quoteValue(a)}`, color: color(i) }));
  // вехи раньше версий: задача вехи подходит и под свою версию, а правило выше важнее
  const items = graph.nodes.filter((n) => n.kind === "milestone");
  const ordered = [...items.filter((n) => n.roadmap_kind !== "version"), ...items.filter((n) => n.roadmap_kind === "version")];
  return ordered.map((n, i) => ({ query: `веха:${quoteValue(n.subtitle || n.label)}`, color: color(i) }));
}

/** Действующие правила: готовый набор по графу или свои. */
export function activeRules(groups: GroupSettings, graph: ProjectGraph): GroupRule[] {
  return groups.preset === null ? groups.rules : presetRules(groups.preset, graph);
}

/** Цвет группы для каждого узла: первое подошедшее правило. Узлы без правила красятся по виду. */
export function nodeTints(nodes: ProjectGraph["nodes"], rules: readonly GroupRule[], ctx: QueryContext): Map<string, string> {
  const parsed = rules
    .map((r) => ({ q: parseQuery(r.query), color: r.color }))
    .filter((r) => r.q.terms.length > 0 && isToken(r.color));
  const tints = new Map<string, string>();
  if (parsed.length === 0) return tints;
  for (const n of nodes) {
    const hit = parsed.find((r) => matchNode(n, r.q, ctx) === "yes");
    if (hit) tints.set(n.key, hit.color);
  }
  return tints;
}

/** Передвинуть правило на место выше (`-1`) или ниже (`1`). */
export function moveRule(rules: readonly GroupRule[], index: number, by: -1 | 1): GroupRule[] {
  const to = index + by;
  if (index < 0 || index >= rules.length || to < 0 || to >= rules.length) return [...rules];
  const next = [...rules];
  [next[index], next[to]] = [next[to]!, next[index]!];
  return next;
}

// --- сохранённые виды

export interface GraphView {
  name: string;
  settings: GraphSettings;
}

export const DEFAULT_VIEW = "Знания";

/** Готовые виды: есть всегда, их нельзя удалить или перезаписать. */
export const BUILTIN_VIEWS: readonly GraphView[] = [
  { name: DEFAULT_VIEW, settings: DEFAULT_SETTINGS },
  {
    name: "Зависимости задач",
    settings: { ...DEFAULT_SETTINGS, collect: ["tasks"], display: { ...DEFAULT_DISPLAY, arrows: true } },
  },
  { name: "Релизы", settings: { ...DEFAULT_SETTINGS, collect: ["milestones"], groups: { preset: "milestone", rules: [] } } },
  {
    name: "Конфликты по файлам",
    settings: { ...DEFAULT_SETTINGS, collect: ["files"], merged: false, groups: { preset: "area", rules: [] } },
  },
];

export const isBuiltin = (name: string): boolean => BUILTIN_VIEWS.some((v) => v.name === name);

export interface ViewStore {
  /** Свои виды проекта. */
  views: GraphView[];
  /** Имя последнего открытого вида. */
  last: string | null;
}

export const EMPTY_STORE: ViewStore = { views: [], last: null };

export const storeKey = (pid: number): string => `sheberhana.graph.views.${pid}`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);

/** Пределы ползунков: [наименьшее, наибольшее, шаг]. */
export const RANGES = {
  textFadeThreshold: [0, 3, 0.1],
  linkWidth: [0.5, 4, 0.5],
  center: [0, 0.3, 0.01],
  repel: [0, 600, 10],
  linkForce: [0, 2, 0.05],
  linkDistance: [10, 200, 5],
} as const satisfies Record<string, readonly [number, number, number]>;

/** Привести что угодно (старую или битую запись) к настройкам: непонятное заменяется значением по умолчанию. */
export function normalizeSettings(raw: unknown): GraphSettings {
  const d = DEFAULT_SETTINGS;
  if (!isObj(raw)) return d;
  const display = isObj(raw.display) ? raw.display : {};
  const forces = isObj(raw.forces) ? raw.forces : {};
  const groups = isObj(raw.groups) ? raw.groups : {};
  const preset = groups.preset;
  const rules = Array.isArray(groups.rules)
    ? groups.rules.flatMap((r): GroupRule[] =>
        isObj(r) && typeof r.query === "string" && typeof r.color === "string" && isToken(r.color)
          ? [{ query: r.query, color: r.color }]
          : [],
      )
    : [];
  const R = RANGES;
  return {
    query: typeof raw.query === "string" ? raw.query : d.query,
    orphans: bool(raw.orphans, d.orphans),
    merged: bool(raw.merged, d.merged),
    ghosts: bool(raw.ghosts, d.ghosts),
    collect: Array.isArray(raw.collect) ? COLLECT_KEYS.filter((c) => (raw.collect as unknown[]).includes(c)) : d.collect,
    groups: {
      preset: preset === "status" || preset === "area" || preset === "milestone" ? preset : preset === null ? null : d.groups.preset,
      rules,
    },
    display: {
      arrows: bool(display.arrows, d.display.arrows),
      linkWidth: num(display.linkWidth, d.display.linkWidth, R.linkWidth[0], R.linkWidth[1]),
      textFadeThreshold: num(display.textFadeThreshold, d.display.textFadeThreshold, R.textFadeThreshold[0], R.textFadeThreshold[1]),
      sizeBy: display.sizeBy === "cost" ? "cost" : "links",
    },
    forces: {
      center: num(forces.center, d.forces.center, R.center[0], R.center[1]),
      repel: num(forces.repel, d.forces.repel, R.repel[0], R.repel[1]),
      linkForce: num(forces.linkForce, d.forces.linkForce, R.linkForce[0], R.linkForce[1]),
      linkDistance: num(forces.linkDistance, d.forces.linkDistance, R.linkDistance[0], R.linkDistance[1]),
    },
  };
}

/** Разобрать запись из `localStorage`; битая или чужая — пустое хранилище. */
export function parseStore(text: string | null): ViewStore {
  if (!text) return EMPTY_STORE;
  try {
    const raw: unknown = JSON.parse(text);
    if (!isObj(raw)) return EMPTY_STORE;
    const views: GraphView[] = [];
    for (const v of Array.isArray(raw.views) ? raw.views : []) {
      if (!isObj(v) || typeof v.name !== "string") continue;
      const name = v.name.trim();
      if (name === "" || isBuiltin(name) || views.some((x) => x.name === name)) continue;
      views.push({ name, settings: normalizeSettings(v.settings) });
    }
    return { views, last: typeof raw.last === "string" ? raw.last : null };
  } catch {
    return EMPTY_STORE;
  }
}

export function loadStore(pid: number): ViewStore {
  try {
    return parseStore(localStorage.getItem(storeKey(pid)));
  } catch {
    return EMPTY_STORE;
  }
}

export function saveStore(pid: number, store: ViewStore): void {
  try {
    localStorage.setItem(storeKey(pid), JSON.stringify({ v: 1, ...store }));
  } catch {
    // хранилище недоступно или переполнено — вид остаётся до перезагрузки
  }
}

/** Все виды: готовые, затем свои. */
export function allViews(store: ViewStore): GraphView[] {
  return [...BUILTIN_VIEWS, ...store.views];
}

export function findView(store: ViewStore, name: string | null): GraphView | undefined {
  return name === null ? undefined : allViews(store).find((v) => v.name === name);
}

/** Какой вид открыть: из адреса, иначе последний, иначе «Знания». */
export function initialView(store: ViewStore, fromUrl: string | null): GraphView {
  return findView(store, fromUrl) ?? findView(store, store.last) ?? BUILTIN_VIEWS[0]!;
}

/** Сохранить свой вид (с тем же именем — перезаписать). Имя готового вида занять нельзя: `null`. */
export function withView(store: ViewStore, name: string, settings: GraphSettings): ViewStore | null {
  const n = name.trim();
  if (n === "" || isBuiltin(n)) return null;
  const view: GraphView = { name: n, settings };
  const at = store.views.findIndex((v) => v.name === n);
  const views = at < 0 ? [...store.views, view] : store.views.map((v, i) => (i === at ? view : v));
  return { views, last: n };
}

export function withoutView(store: ViewStore, name: string): ViewStore {
  return { views: store.views.filter((v) => v.name !== name), last: store.last === name ? null : store.last };
}

/** Настройки совпадают (вид не изменён). */
export function sameSettings(a: GraphSettings, b: GraphSettings): boolean {
  return JSON.stringify(normalizeSettings(a)) === JSON.stringify(normalizeSettings(b));
}
