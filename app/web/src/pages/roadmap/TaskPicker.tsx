import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { RoadmapItem, Task } from "@sheberhana/shared";
import { ErrorState, InlineError, LoadingState, StatusBadge, TaskId, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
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

  const free = (tasks.data ?? []).filter((t) => !t.merged && t.status !== "old" && !planned.has(t.id));
  const needle = filter.trim().toLowerCase();
  const shown = needle ? free.filter((t) => `${t.id} ${t.title}`.toLowerCase().includes(needle)) : free;

  const add = useMutation({
    mutationFn: () => setRoadmapTasks(pid, item.id, [...current, ...picked]),
    onSuccess: async () => {
      notifyOk(picked.length === 1 ? "Задача добавлена" : `Добавлено задач: ${picked.length}`, picked.join(", "));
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
  const where = item.kind === "version" ? versionName(item) : `веху «${item.title}»`;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Добавить задачи</DialogTitle>
          <DialogDescription>В {where}: невлитые задачи проекта, которых ещё нет на карте.</DialogDescription>
        </DialogHeader>
        <form className="m-0 flex min-w-0 flex-col gap-3" onSubmit={submit}>
          {tasks.isError ? (
            <ErrorState error={tasks.error} title="Задачи не загрузились" onRetry={() => void tasks.refetch()} />
          ) : !tasks.data ? (
            <LoadingState rows={2} text="задачи…" />
          ) : free.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">Свободных невлитых задач нет: все уже на карте или влиты.</p>
          ) : (
            <>
              <Input aria-label="Найти задачу" placeholder="Найти по ID или названию" value={filter} onChange={(e) => setFilter(e.target.value)} />
              {shown.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">Ничего не найдено</p>
              ) : (
                <ul className="m-0 flex max-h-[45vh] list-none flex-col divide-y divide-border overflow-y-auto rounded-md border border-border p-0">
                  {shown.map((t) => (
                    <li key={t.id}>
                      <label className="flex cursor-pointer items-start gap-2 px-3 py-1.5 text-sm">
                        <Checkbox
                          className="mt-0.5"
                          aria-label={`${t.id} ${t.title}`}
                          checked={picked.includes(t.id)}
                          disabled={busy}
                          onCheckedChange={(v) => toggle(t.id, v === true)}
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="[overflow-wrap:anywhere]">{t.title}</span>
                          <TaskId id={t.id} className="whitespace-normal [overflow-wrap:anywhere]" />
                        </span>
                        <StatusBadge status={t.status} />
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
              Отмена
            </Button>
            <Button type="submit" disabled={busy || picked.length === 0} aria-busy={busy || undefined}>
              {picked.length > 0 ? `Добавить (${picked.length})` : "Добавить"}
              {busy ? " …" : ""}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
