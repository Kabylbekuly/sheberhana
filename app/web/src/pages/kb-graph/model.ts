import { GRAPH_HUB_KINDS } from "@sheberhana/shared";
import type {
  GraphFullEdge as GraphEdge,
  GraphFullNode as GraphNode,
  GraphFullNodeKind,
  GraphHubKind,
} from "@sheberhana/shared";
import { t } from "@/i18n";
import { kbPageUrl } from "../kb/labels.tsx";

// Чистые помощники графа: поиск, соседи, размеры, адреса узлов.

export const KIND_LABEL: Record<GraphFullNodeKind, string> = {
  page: t("Страницы"),
  task: t("Задачи"),
  agent: t("Агенты"),
  ghost: t("Призраки"),
  idea: t("Идеи"),
  plan: t("Планы"),
  milestone: t("Вехи"),
  file: t("Каталоги"),
  sprint: t("Спринты"),
  area: t("Области"),
};

export const KIND_ONE: Record<GraphFullNodeKind, string> = {
  page: t("страница"),
  task: t("задача"),
  agent: t("агент"),
  ghost: t("пустая ссылка"),
  idea: t("идея"),
  plan: t("план"),
  milestone: t("веха"),
  file: t("каталог"),
  sprint: t("спринт"),
  area: t("область"),
};

const HUBS: ReadonlySet<string> = new Set(GRAPH_HUB_KINDS);

/** Узел-хаб: идея, план, веха, каталог, спринт, область. */
export function isHub(kind: GraphFullNodeKind): kind is GraphHubKind {
  return HUBS.has(kind);
}

/** То же для любой строки (вид из ключа узла или адреса): имена из прототипа объекта — не хабы. */
export function isHubKind(kind: string): kind is GraphHubKind {
  return HUBS.has(kind);
}

/**
 * Какие хабы запросить, чтобы узел с этим ключом попал в граф: у идеи — ещё и планы (идея связана с задачами
 * только через план). Ключ обычного узла — пустой список.
 */
export function hubsForKey(key: string): GraphHubKind[] {
  const at = key.indexOf(":");
  const kind = at < 0 ? "" : key.slice(0, at);
  if (!isHubKind(kind)) return [];
  return kind === "idea" ? ["idea", "plan"] : [kind];
}

/** Соседи каждого узла (без повторов). */
export function neighbours(edges: readonly GraphEdge[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    const s = m.get(a) ?? new Set<string>();
    s.add(b);
    m.set(a, s);
  };
  for (const e of edges) {
    if (e.from === e.to) continue;
    add(e.from, e.to);
    add(e.to, e.from);
  }
  return m;
}

/** Без регистра, «ё» как «е», без пробелов по краям. */
export const norm = (s: string) => s.toLocaleLowerCase("ru").replace(/ё/g, "е").trim();

/** Узлы, у которых подпись (или ID) содержит запрос; порядок — по числу связей, затем по подписи. */
export function searchNodes(nodes: readonly GraphNode[], q: string): GraphNode[] {
  const needle = norm(q);
  if (needle === "") return [];
  return nodes
    .filter((n) => norm(n.label).includes(needle) || norm(n.id).includes(needle))
    .sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label, "ru"));
}

/** Радиус узла по числу связей. */
export function nodeRadius(degree: number): number {
  return Math.min(22, 6 + 3 * Math.sqrt(degree));
}

/** От чего зависит размер узла: число связей или расход задачи. */
export type SizeBy = "links" | "cost";

/** Хаб не мельче этого: кластер должен быть виден. */
export const HUB_MIN_RADIUS = 11;

/**
 * Радиус узла. По связям — как `nodeRadius`; по расходу — задача растёт с корнем доли от самого дорогого
 * (`maxCost`), остальные узлы и задачи без расхода — наименьшие. Хаб всегда по связям и не мельче `HUB_MIN_RADIUS`.
 */
export function sizedRadius(n: Pick<GraphNode, "kind" | "degree" | "cost">, sizeBy: SizeBy, maxCost: number): number {
  if (isHub(n.kind)) return Math.max(HUB_MIN_RADIUS, nodeRadius(n.degree));
  if (sizeBy === "links") return nodeRadius(n.degree);
  const cost = n.kind === "task" ? Math.max(0, n.cost ?? 0) : 0;
  if (maxCost <= 0 || cost <= 0) return 6;
  return 6 + 16 * Math.sqrt(Math.min(1, cost / maxCost));
}

/** Порог «крупного» узла: подпись видна всегда и узел доступен по Tab. */
export const BIG_DEGREE = 3;
/** На маленьком графе крупные все. */
export const SMALL_GRAPH = 24;

/** Крупный узел: много связей, хаб или маленький граф. */
export function isBig(n: Pick<GraphNode, "kind" | "degree">, total: number): boolean {
  return total <= SMALL_GRAPH || n.degree >= BIG_DEGREE || isHub(n.kind);
}

/**
 * Куда ведёт узел: страница, задача, агент; призрак — создание страницы с этим заголовком;
 * идея и план — их экраны; веха — дорожная карта; каталог — дерево файлов; спринт и область — доска проекта.
 */
export function nodeUrl(pid: number, n: Pick<GraphNode, "kind" | "id">): string {
  switch (n.kind) {
    case "page":
      return kbPageUrl(pid, Number(n.id));
    case "task":
      return `/p/${pid}/tasks/${encodeURIComponent(n.id)}`;
    case "agent":
      return `/agents/${encodeURIComponent(n.id)}`;
    case "ghost":
      return `/p/${pid}/kb/new?title=${encodeURIComponent(n.id)}`;
    case "idea":
      return `/p/${pid}/chats/${encodeURIComponent(n.id)}`;
    case "plan":
      return `/p/${pid}/plans/${encodeURIComponent(n.id)}`;
    case "milestone":
      return `/p/${pid}/overview?tab=roadmap`;
    case "file":
      return `/p/${pid}/overview?tab=tree`;
    default:
      return `/p/${pid}`;
  }
}

/** Подпись узла для экранного чтеца. */
export function nodeAriaLabel(n: Pick<GraphNode, "kind" | "label" | "degree">): string {
  return t("{kind} «{label}», связей: {n}", { kind: KIND_ONE[n.kind], label: n.label, n: n.degree });
}
