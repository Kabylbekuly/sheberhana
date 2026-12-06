import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RoadmapMilestoneNode, RoadmapTree } from "@sheberhana/shared";
import { notifyError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { t, tNodes } from "@/i18n";
import { getRoadmap, getTaskRoadmap, qk, setRoadmapTasks } from "../../api.ts";
import { placeName, versionName } from "./labels.tsx";

const NONE = "";

function findNode(tree: RoadmapTree, id: number): RoadmapMilestoneNode | undefined {
  for (const v of tree.versions) {
    if (v.id === id) return v;
    const m = v.milestones.find((x) => x.id === id);
    if (m) return m;
  }
  return undefined;
}

/**
 * Строка «Веха» в полях задачи: где задача лежит на дорожной карте, и выбор другой вехи или версии.
 * Карта грузится только по «Выбрать». Задача выпущенной версии не переносится — её состав записан в тег.
 */
export function TaskMilestone({ pid, taskId }: { pid: number; taskId: string }) {
  const client = useQueryClient();
  const [choosing, setChoosing] = useState(false);
  const place = useQuery({ queryKey: qk.taskRoadmap(pid, taskId), queryFn: () => getTaskRoadmap(pid, taskId) });
  const tree = useQuery({ queryKey: qk.roadmap(pid), queryFn: () => getRoadmap(pid), enabled: choosing });

  const change = useMutation({
    mutationFn: async (to: number | null) => {
      const map = await client.fetchQuery({ queryKey: qk.roadmap(pid), queryFn: () => getRoadmap(pid) });
      const from = place.data?.item ? findNode(map, place.data.item.id) : undefined;
      // задача лежит только в одном месте: сначала убрать из прежнего, потом положить в новое
      if (from) await setRoadmapTasks(pid, from.id, from.tasks.filter((x) => x !== taskId));
      if (to !== null) {
        const target = findNode(map, to);
        if (!target) throw new Error(t("Этой вехи уже нет на карте"));
        await setRoadmapTasks(pid, to, [...target.tasks.filter((x) => x !== taskId), taskId]);
      }
    },
    onSuccess: (_r, to) => {
      notifyOk(to === null ? t("Задача убрана с карты") : t("Веха изменена"), taskId);
      setChoosing(false);
    },
    onError: (e) => notifyError(e, t("Веха не изменена")),
    onSettled: () => client.invalidateQueries({ queryKey: qk.roadmap(pid) }),
  });

  if (place.isError) return <span className="text-muted-foreground">{t("не загрузилась")}</span>;
  if (!place.data) return <span className="text-muted-foreground">…</span>;
  const { item, version } = place.data;
  const released = version?.status === "released";
  const link = `/p/${pid}/overview?tab=roadmap`;

  if (choosing) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {tree.isError ? (
          <span className="text-muted-foreground">{t("Дорожная карта не загрузилась")}</span>
        ) : !tree.data ? (
          <span className="text-muted-foreground">{t("дорожная карта…")}</span>
        ) : tree.data.versions.every((v) => v.status === "released") && !item ? (
          <span className="text-muted-foreground">
            {tNodes("Невыпущенных версий нет — {link}", { link: <Link key="link" to={link}>{t("создайте версию")}</Link> })}
          </span>
        ) : (
          <Select
            size="sm"
            aria-label={t("Веха")}
            value={item ? String(item.id) : NONE}
            disabled={change.isPending}
            onValueChange={(v) => change.mutate(v === NONE ? null : Number(v))}
            options={[
              { value: NONE, label: t("не на карте") },
              ...tree.data.versions
                .filter((v) => v.status !== "released")
                .flatMap((v) => [
                  { value: String(v.id), label: t("v{key} — вне вех", { key: v.key }), group: versionName(v) },
                  ...v.milestones.map((m) => ({ value: String(m.id), label: m.title, group: versionName(v) })),
                ]),
            ]}
          />
        )}
        <Button type="button" variant="ghost" size="sm" disabled={change.isPending} onClick={() => setChoosing(false)}>
          {t("Отмена")}
        </Button>
      </div>
    );
  }
  return (
    <div data-part="task-milestone" className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {item ? <Link to={link}>{placeName(item, version)}</Link> : <span className="text-muted-foreground">{t("не на карте")}</span>}
      {released ? (
        <span className="text-xs text-muted-foreground">{t("версия выпущена")}</span>
      ) : (
        <Button type="button" variant="ghost" size="sm" onClick={() => setChoosing(true)}>
          {item ? t("Изменить") : t("Выбрать")}
        </Button>
      )}
    </div>
  );
}
