import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { RoadmapItem, Task } from "@sheberhana/shared";
import { ErrorState, InlineError, LoadingState, StatusBadge, TaskId, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { qk, setRoadmapTasks } from "../../api.ts";
import { versionName } from "./labels.tsx";

/**
 * «Добавить задачи»: невлитые задачи проекта, которых ещё нет на карте (задача лежит только в одной версии или вехе).
 * Сервис принимает набор целиком, поэтому шлём прежние задачи элемента вместе с выбранными.
 */
export function TaskPicker({
  pid,
  item,
  current,
  planned,
  tasks,
  onClose,
}: {
  pid: number;
  item: RoadmapItem;
  /** задачи, уже лежащие в этом элементе */
  current: string[];
  /** задачи, лежащие где-либо на карте */
  planned: Set<string>;
  tasks: UseQueryResult<Task[]>;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState("");

  const free = (tasks.data ?? []).filter((x) => !x.merged && x.status !== "old" && !planned.has(x.id));
  const needle = filter.trim().toLowerCase();
  const shown = needle ? free.filter((x) => `${x.id} ${x.title}`.toLowerCase().includes(needle)) : free;

  const add = useMutation({
    mutationFn: () => setRoadmapTasks(pid, item.id, [...current, ...picked]),
    onSuccess: async () => {
      notifyOk(picked.length === 1 ? t("Задача добавлена") : t("Добавлено задач: {n}", { n: picked.length }), picked.join(", "));
      await client.invalidateQueries({ queryKey: qk.roadmap(pid) });
      onClose();
    },
  });
  const busy = add.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (picked.length === 0 || busy) return;
    add.mutate();
  }
  const toggle = (id: string, on: boolean) => setPicked((p) => (on ? [...p.filter((x) => x !== id), id] : p.filter((x) => x !== id)));
  const where =
    item.kind === "version"
      ? t("В {name}: невлитые задачи проекта, которых ещё нет на карте.", { name: versionName(item) })
      : t("В веху «{title}»: невлитые задачи проекта, которых ещё нет на карте.", { title: item.title });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t("Добавить задачи")}</DialogTitle>
          <DialogDescription>{where}</DialogDescription>
        </DialogHeader>
        <form className="m-0 flex min-w-0 flex-col gap-3" onSubmit={submit}>
          {tasks.isError ? (
            <ErrorState error={tasks.error} title={t("Задачи не загрузились")} onRetry={() => void tasks.refetch()} />
          ) : !tasks.data ? (
            <LoadingState rows={2} text={t("задачи…")} />
          ) : free.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">{t("Свободных невлитых задач нет: все уже на карте или влиты.")}</p>
          ) : (
            <>
              <Input aria-label={t("Найти задачу")} placeholder={t("Найти по ID или названию")} value={filter} onChange={(e) => setFilter(e.target.value)} />
              {shown.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">{t("Ничего не найдено")}</p>
              ) : (
                <ul className="m-0 flex max-h-[45vh] list-none flex-col divide-y divide-border overflow-y-auto rounded-md border border-border p-0">
                  {shown.map((x) => (
                    <li key={x.id}>
                      <label className="flex cursor-pointer items-start gap-2 px-3 py-1.5 text-sm">
                        <Checkbox
                          className="mt-0.5"
                          aria-label={`${x.id} ${x.title}`}
                          checked={picked.includes(x.id)}
                          disabled={busy}
                          onCheckedChange={(v) => toggle(x.id, v === true)}
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="[overflow-wrap:anywhere]">{x.title}</span>
                          <TaskId id={x.id} className="whitespace-normal [overflow-wrap:anywhere]" />
                        </span>
                        <StatusBadge status={x.status} />
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          <InlineError error={add.error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={busy || picked.length === 0} aria-busy={busy || undefined}>
              {picked.length > 0 ? t("Добавить ({n})", { n: picked.length }) : t("Добавить")}
              {busy ? " …" : ""}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
