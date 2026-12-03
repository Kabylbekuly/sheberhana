import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RoadmapMilestoneNode, RoadmapTree } from "@sheberhana/shared";
import { notifyError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select";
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
      if (from) await setRoadmapTasks(pid, from.id, from.tasks.filter((t) => t !== taskId));
      if (to !== null) {
        const target = findNode(map, to);
        if (!target) throw new Error("Этой вехи уже нет на карте");
        await setRoadmapTasks(pid, to, [...target.tasks.filter((t) => t !== taskId), taskId]);
      }
    },
    onSuccess: (_r, to) => {
      notifyOk(to === null ? "Задача убрана с карты" : "Веха изменена", taskId);
      setChoosing(false);
    },
    onError: (e) => notifyError(e, "Веха не изменена"),
    onSettled: () => client.invalidateQueries({ queryKey: qk.roadmap(pid) }),
  });

  if (place.isError) return <span className="text-muted-foreground">не загрузилась</span>;
  if (!place.data) return <span className="text-muted-foreground">…</span>;
  const { item, version } = place.data;
  const released = version?.status === "released";
  const link = `/p/${pid}/overview?tab=roadmap`;

  if (choosing) {
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {tree.isError ? (
          <span className="text-muted-foreground">Дорожная карта не загрузилась</span>
        ) : !tree.data ? (
          <span className="text-muted-foreground">дорожная карта…</span>
        ) : tree.data.versions.every((v) => v.status === "released") && !item ? (
          <span className="text-muted-foreground">
            Невыпущенных версий нет — <Link to={link}>создайте версию</Link>
          </span>
        ) : (
          <NativeSelect
            size="sm"
            aria-label="Веха"
            value={item ? String(item.id) : NONE}
            disabled={change.isPending}
            onChange={(e) => change.mutate(e.target.value === NONE ? null : Number(e.target.value))}
          >
            <NativeSelectOption value={NONE}>не на карте</NativeSelectOption>
            {tree.data.versions
              .filter((v) => v.status !== "released")
              .map((v) => (
                <NativeSelectOptGroup key={v.id} label={versionName(v)}>
                  <NativeSelectOption value={String(v.id)}>v{v.key} — вне вех</NativeSelectOption>
                  {v.milestones.map((m) => (
                    <NativeSelectOption key={m.id} value={String(m.id)}>
                      {m.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelectOptGroup>
              ))}
          </NativeSelect>
        )}
        <Button type="button" variant="ghost" size="sm" disabled={change.isPending} onClick={() => setChoosing(false)}>
          Отмена
        </Button>
      </div>
    );
  }
  return (
    <div data-part="task-milestone" className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {item ? <Link to={link}>{placeName(item, version)}</Link> : <span className="text-muted-foreground">не на карте</span>}
      {released ? (
        <span className="text-xs text-muted-foreground">версия выпущена</span>
      ) : (
        <Button type="button" variant="ghost" size="sm" onClick={() => setChoosing(true)}>
          {item ? "Изменить" : "Выбрать"}
        </Button>
      )}
    </div>
  );
}
