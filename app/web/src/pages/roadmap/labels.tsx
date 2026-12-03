import type { RoadmapItem, RoadmapMilestoneNode, RoadmapStats, RoadmapStatus, RoadmapTree } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { notifyError, notifyOk } from "@/components/app";

/** Статус версии и вехи. «Выпущена» бывает только у версии — её ставит релиз. */
export const ROADMAP_STATUS_LABEL: Record<RoadmapStatus, string> = {
  planned: "В планах",
  active: "В работе",
  released: "Выпущена",
};

export function RoadmapStatusBadge({ status }: { status: RoadmapStatus }) {
  return (
    <Badge data-roadmap-status={status} variant={status === "planned" ? "outline" : "secondary"} className={status === "released" ? "text-success" : undefined}>
      {ROADMAP_STATUS_LABEL[status]}
    </Badge>
  );
}

/** «сделано 7 из 12 · влито 5»; задач нет — «задач нет». */
export function progressText(s: RoadmapStats): string {
  if (s.total === 0) return "задач нет";
  const work = s.in_work > 0 ? ` · в работе ${s.in_work}` : "";
  return `сделано ${s.done} из ${s.total} · влито ${s.merged}${work}`;
}

/** Версия: `v0.6 «Тема»`. */
export const versionName = (v: Pick<RoadmapItem, "key" | "title">) => `v${v.key} «${v.title}»`;

/** Где лежит задача, одной строкой: `v0.6 · Веха` или `v0.6 «Тема»`. */
export function placeName(item: RoadmapItem, version: RoadmapItem | null): string {
  if (item.kind === "version" || !version) return item.kind === "version" ? versionName(item) : item.title;
  return `v${version.key} · ${item.title}`;
}

/** Все задачи версии: её собственные и задачи её вех. */
export const versionTasks = (v: { tasks: string[]; milestones: RoadmapMilestoneNode[] }): string[] => [
  ...v.tasks,
  ...v.milestones.flatMap((m) => m.tasks),
];

/** Задачи, уже лежащие где-то на карте: задача бывает только в одной версии или вехе. */
export function plannedTasks(tree: RoadmapTree): Set<string> {
  return new Set(tree.versions.flatMap(versionTasks));
}

export function copyText(value: string, what: string) {
  navigator.clipboard.writeText(value).then(
    () => notifyOk("Скопировано", what),
    (e: unknown) => notifyError(e),
  );
}
