import { z } from "zod";
import { KbLinkKindSchema, KbPageKindSchema } from "./kb.ts";
import { RoadmapKindSchema } from "./roadmap.ts";
import { TaskStatusSchema } from "./task.ts";

// Граф проекта (SPR-22-SERVER-ADD_KB_LINKS): страницы, задачи, агенты и пустые ссылки — узлы;
// ссылки [[...]], дерево страниц и подзадачи — рёбра.
// SPR-42-SERVER-GRAPH_RELATIONS: по запросу (`hubs`, `deps`) — узлы-хабы (идеи, планы, вехи, каталоги,
// спринты, области) и рёбра связей из базы. Базовые виды не расширены, чтобы сайт со справочниками
// `Record<GraphNodeKind, …>` не ломался; полный набор — в схемах `GraphFull*`.

/** Вид узла; ghost — цель пустой ссылки (такой страницы, задачи или агента нет). */
export const GraphNodeKindSchema = z.enum(["page", "task", "agent", "ghost"]);
export type GraphNodeKind = z.infer<typeof GraphNodeKindSchema>;

export const GRAPH_NODE_KINDS = GraphNodeKindSchema.options;

/**
 * Узлы-хабы. Ключи: `idea:<id оркестра>`, `plan:<id>`, `milestone:<id roadmap_items>`,
 * `file:<каталог>`, `sprint:<номер>`, `area:<ОБЛАСТЬ>`.
 */
export const GraphHubKindSchema = z.enum(["idea", "plan", "milestone", "file", "sprint", "area"]);
export type GraphHubKind = z.infer<typeof GraphHubKindSchema>;

export const GRAPH_HUB_KINDS = GraphHubKindSchema.options;

/** Любой вид узла: базовый или хаб. */
export const GraphFullNodeKindSchema = z.enum([...GRAPH_NODE_KINDS, ...GRAPH_HUB_KINDS]);
export type GraphFullNodeKind = z.infer<typeof GraphFullNodeKindSchema>;

export const GraphEdgeKindSchema = z.enum(["link", "parent", "subtask"]);
export type GraphEdgeKind = z.infer<typeof GraphEdgeKindSchema>;

/**
 * Рёбра связей из базы: depends — задача → задача, от которой она зависит; plan — план → задача;
 * idea — идея → план; milestone — версия → веха и веха (или версия) → задача; touches — задача → каталог;
 * in_sprint, in_area — хаб → задача.
 */
export const GraphRelationKindSchema = z.enum(["depends", "plan", "idea", "milestone", "touches", "in_sprint", "in_area"]);
export type GraphRelationKind = z.infer<typeof GraphRelationKindSchema>;

export const GraphFullEdgeKindSchema = z.enum([...GraphEdgeKindSchema.options, ...GraphRelationKindSchema.options]);
export type GraphFullEdgeKind = z.infer<typeof GraphFullEdgeKindSchema>;

const nodeShape = {
  /** Ключ узла в графе: `page:12`, `task:SPR-1-A-X`, `agent:3`, `ghost:page:заголовок`, `file:app/server`. */
  key: z.string(),
  kind: GraphNodeKindSchema,
  /** id сущности: страницы и агента — число строкой, задачи — её ID, у призрака — текст цели. */
  id: z.string(),
  label: z.string(),
  /** У агента — «роль · модель», у версии и вехи — ключ (если задан); у прочих null. */
  subtitle: z.string().nullable(),
  /** Статус задачи; у прочих null. */
  status: TaskStatusSchema.nullable(),
  /** Вид страницы; у прочих null. */
  page_kind: KbPageKindSchema.nullable(),
  /** Чем был бы призрак: страница, задача или агент; у прочих null. */
  link_kind: KbLinkKindSchema.nullable(),
  /** У задачи: участвует хоть в одной ссылке [[...]]; у прочих false. */
  with_links: z.boolean(),
  /** Число рёбер узла в отданном графе. */
  degree: z.number().int().min(0),
  // Поля ниже сервис отдаёт всегда (SPR-42); необязательны для старых записей.
  /** Область задачи; у прочих null. */
  area: z.string().nullable().optional(),
  /** Спринт задачи; у прочих null. */
  sprint: z.number().int().nullable().optional(),
  /** Дата создания: у задачи, идеи, плана, версии и вехи; у прочих null. */
  created: z.string().nullable().optional(),
  /** Когда задача влита; у прочих null. */
  merged: z.string().nullable().optional(),
  /** Расход задачи, $; у прочих null. */
  cost: z.number().nullable().optional(),
  /** У узла milestone — версия или веха; у прочих null. */
  roadmap_kind: RoadmapKindSchema.nullable().optional(),
};

export const GraphNodeSchema = z.object(nodeShape);
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  kind: GraphEdgeKindSchema,
  /** Ключи узлов: для parent и subtask — от родителя к ребёнку. */
  from: z.string(),
  to: z.string(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const ProjectGraphSchema = z.object({
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
});
export type ProjectGraph = z.infer<typeof ProjectGraphSchema>;

/** Узел с любым видом, включая хабы. */
export const GraphFullNodeSchema = z.object({ ...nodeShape, kind: GraphFullNodeKindSchema });
export type GraphFullNode = z.infer<typeof GraphFullNodeSchema>;

export const GraphFullEdgeSchema = GraphEdgeSchema.extend({ kind: GraphFullEdgeKindSchema });
export type GraphFullEdge = z.infer<typeof GraphFullEdgeSchema>;

/** Ответ `GET /api/projects/:pid/graph` с любыми `hubs` и `deps`. */
export const ProjectGraphFullSchema = z.object({
  nodes: z.array(GraphFullNodeSchema),
  edges: z.array(GraphFullEdgeSchema),
});
export type ProjectGraphFull = z.infer<typeof ProjectGraphFullSchema>;

export type GraphQuery = {
  /** Какие виды узлов отдавать; по умолчанию все. */
  kinds: GraphNodeKind[];
  /** Отдавать ли узлы без связей; по умолчанию нет. */
  orphans: boolean;
  /** Какие хабы добавить; нет поля — никаких. */
  hubs?: GraphHubKind[];
  /** Отдавать ли рёбра depends; нет поля — нет. */
  deps?: boolean;
};

const isYes = (v: unknown): boolean => {
  const o = typeof v === "string" ? v.trim().toLowerCase() : "";
  return o === "1" || o === "true" || o === "yes";
};

/**
 * Разбор параметров `kinds` и `hubs` (через запятую), `orphans` и `deps` (`1`/`true`/`yes`).
 * Неизвестный вид или хаб — ошибка с текстом. `hubs` и `deps` попадают в ответ, только если заданы.
 */
export function parseGraphQuery(raw: { kinds?: unknown; orphans?: unknown; hubs?: unknown; deps?: unknown }): GraphQuery | { error: string } {
  let kinds: GraphNodeKind[] = [...GRAPH_NODE_KINDS];
  if (typeof raw.kinds === "string" && raw.kinds.trim() !== "") {
    const picked: GraphNodeKind[] = [];
    for (const part of raw.kinds.split(",")) {
      const p = part.trim();
      if (p === "") continue;
      const k = GraphNodeKindSchema.safeParse(p);
      if (!k.success) return { error: `kinds: неизвестный вид «${p}» — нужны ${GRAPH_NODE_KINDS.join(", ")}` };
      if (!picked.includes(k.data)) picked.push(k.data);
    }
    kinds = picked;
  }
  const q: GraphQuery = { kinds, orphans: isYes(raw.orphans) };
  if (raw.hubs !== undefined) {
    if (typeof raw.hubs !== "string") return { error: "hubs: укажите один раз, виды через запятую" };
    const hubs: GraphHubKind[] = [];
    for (const part of raw.hubs.split(",")) {
      const p = part.trim();
      if (p === "") continue;
      const h = GraphHubKindSchema.safeParse(p);
      if (!h.success) return { error: `hubs: неизвестный хаб «${p}» — нужны ${GRAPH_HUB_KINDS.join(", ")}` };
      if (!hubs.includes(h.data)) hubs.push(h.data);
    }
    if (hubs.length > 0) q.hubs = hubs;
  }
  if (raw.deps !== undefined) {
    if (typeof raw.deps !== "string") return { error: "deps: укажите один раз: 1 или 0" };
    if (isYes(raw.deps)) q.deps = true;
  }
  return q;
}
