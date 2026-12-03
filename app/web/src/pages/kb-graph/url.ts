/** Параметр адреса графа: ключ узла, который сразу выделен (`task:ID`, `page:12`, `idea:3`). */
export const GRAPH_NODE_PARAM = "node";

/** Адрес графа проекта; `node` — ключ узла, который будет выделен. */
export function kbGraphUrl(pid: number, node?: string): string {
  const base = `/p/${pid}/kb/graph`;
  return node ? `${base}?${GRAPH_NODE_PARAM}=${encodeURIComponent(node)}` : base;
}
