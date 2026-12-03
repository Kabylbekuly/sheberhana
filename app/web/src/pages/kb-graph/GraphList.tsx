import { useMemo } from "react";
import { Link } from "react-router";
import type { ProjectGraphFull as ProjectGraph } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { StatusBadge } from "@/components/app";
import { KIND_ONE, neighbours, nodeUrl } from "./model.ts";

/** Соседей в строке не больше — остальные числом. */
const MAX_NEAR = 8;

/** Вид «Список»: та же картина таблицей — узел, вид, число связей и соседи. */
export function GraphList({
  pid,
  graph,
  matches,
  selected,
}: {
  pid: number;
  graph: ProjectGraph;
  matches: ReadonlySet<string>;
  selected: string | null;
}) {
  const near = useMemo(() => neighbours(graph.edges), [graph.edges]);
  const byKey = useMemo(() => new Map(graph.nodes.map((n) => [n.key, n])), [graph.nodes]);
  const rows = useMemo(
    () => [...graph.nodes].sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label, "ru")),
    [graph.nodes],
  );

  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table aria-label={`Узлы графа: ${graph.nodes.length}`} className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th scope="col" className="px-3 py-2 font-medium">
              Узел
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Вид
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Связей
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Соседи
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((n) => {
            const ns = [...(near.get(n.key) ?? [])].map((k) => byKey.get(k)).filter((x) => x !== undefined);
            return (
              <tr
                key={n.key}
                data-key={n.key}
                data-match={matches.has(n.key) || undefined}
                className={cn(
                  "border-b border-border last:border-b-0",
                  matches.has(n.key) && "bg-accent",
                  n.key === selected && "outline-2 outline-ring",
                )}
              >
                <td className="px-3 py-1.5">
                  <Link
                    id={`graph-row-${n.key}`}
                    to={nodeUrl(pid, n)}
                    className="text-foreground! [overflow-wrap:anywhere]"
                  >
                    {n.label}
                  </Link>
                  {n.subtitle ? <span className="ml-2 text-xs text-muted-foreground">{n.subtitle}</span> : null}
                </td>
                <td className="px-3 py-1.5 text-xs whitespace-nowrap text-muted-foreground">
                  <span className="inline-flex items-center gap-2">
                    {KIND_ONE[n.kind]}
                    {n.kind === "task" && n.status ? <StatusBadge status={n.status} /> : null}
                  </span>
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums">{n.degree}</td>
                <td className="px-3 py-1.5 text-xs text-muted-foreground">
                  {ns.length === 0
                    ? "—"
                    : ns.slice(0, MAX_NEAR).map((m, i) => (
                        <span key={m.key}>
                          {i > 0 ? ", " : null}
                          <Link to={nodeUrl(pid, m)} className="text-muted-foreground! hover:underline">
                            {m.label}
                          </Link>
                        </span>
                      ))}
                  {ns.length > MAX_NEAR ? ` и ещё ${ns.length - MAX_NEAR}` : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
