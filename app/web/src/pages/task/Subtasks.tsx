import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { TaskIdSchema, type Task, type TaskDetail } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { InlineError, LoadingState, StatusBadge, TaskId, notifyOk } from "@/components/app";
import { ErrorState } from "@/components/app";
import { t } from "@/i18n";
import { createTask, listSubtasks, listTasks, qk } from "../../api.ts";
import { BoardRow, useBoardActions } from "../board/board-kit.tsx";
import { BOARD_COLUMNS } from "../board/columns.tsx";
import { EpicProgress, epicSummary, type EpicSummary } from "../board/epic.tsx";
import { Swarm } from "./swarm/Swarm.tsx";

/** Первый свободный id подзадачи: `<родитель>_2`, `_3`… Подходящий под `TaskIdSchema` или `null`. */
export function nextSubtaskId(parentId: string, taken: Iterable<string>): string | null {
  const used = new Set(taken);
  for (let n = 2; n < 1000; n++) {
    const id = `${parentId}_${n}`;
    if (!used.has(id)) return TaskIdSchema.safeParse(id).success ? id : null;
  }
  return null;
}

const VIEW_KEY = "sheberhana.task.subtasks.view";
type View = "list" | "board";

function readView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === "board" ? "board" : "list";
  } catch {
    return "list";
  }
}

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

function AddSubtask({ pid, parent, taken }: { pid: number; parent: TaskDetail; taken: string[] }) {
  const client = useQueryClient();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = title.trim();
    if (!text || busy) return;
    const id = nextSubtaskId(parent.id, taken);
    if (!id) {
      setError(new Error(t("Не удалось подобрать номер подзадачи")));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createTask(pid, { id, title: text, priority: parent.priority, draft: true, parent_id: parent.id });
      setTitle("");
      notifyOk(t("Подзадача добавлена"), id);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
        client.invalidateQueries({ queryKey: qk.task(pid, parent.id) }),
      ]);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2" aria-label={t("Добавить подзадачу")}>
      <div className="flex gap-2">
        <Input
          aria-label={t("Заголовок подзадачи")}
          placeholder={t("Заголовок новой подзадачи")}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={busy}
          className="h-8 min-w-0 flex-1"
        />
        <Button type="submit" size="sm" disabled={busy || !title.trim()}>
          <PlusIcon aria-hidden="true" />
          {t("Добавить подзадачу")}
        </Button>
      </div>
      <InlineError error={error} />
    </form>
  );
}

function SubtaskList({ pid, items }: { pid: number; items: Task[] }) {
  return (
    <ul aria-label={t("Список подзадач")} className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
      {items.map((item) => (
        <li key={item.id} className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-sm">
          <StatusBadge status={item.status} className="shrink-0" />
          <Link to={taskUrl(pid, item.id)} className="min-w-0 flex-1 truncate text-foreground! no-underline">
            {item.title}
          </Link>
          <TaskId id={item.id} className="max-sm:hidden" />
        </li>
      ))}
    </ul>
  );
}

/** Блок «Подзадачи · 3 из 7»: полоса прогресса, список или своя доска, добавление. */
export function Subtasks({ pid, task }: { pid: number; task: TaskDetail }) {
  const client = useQueryClient();
  const [view, setView] = useState<View>(readView);
  const subs = useQuery({ queryKey: qk.subtasks(pid, task.id), queryFn: () => listSubtasks(pid, task.id), refetchInterval: task.swarm && !task.swarm.finished ? 3000 : false });
  // общий список проекта живёт на событиях сокета: его смена — повод перечитать подзадачи
  const all = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const { handlers, dialogs } = useBoardActions(qk.subtasks(pid, task.id));

  const stamp = all.dataUpdatedAt;
  useEffect(() => {
    if (stamp) void client.invalidateQueries({ queryKey: qk.subtasks(pid, task.id) });
  }, [stamp, client, pid, task.id]);

  function pick(v: string) {
    if (v !== "list" && v !== "board") return;
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // выбор живёт до перезагрузки
    }
  }

  const items = subs.data ?? [];
  // тот же прогресс, что на карточке доски; пока список грузится — по счётчику из самой задачи
  const summary: EpicSummary = subs.data
    ? epicSummary(items)
    : { ...epicSummary([]), total: task.children?.total ?? 0, merged: task.children?.done ?? 0 };
  const cost = items.reduce((s, item) => s + (item.cost || 0), 0) + (task.cost || 0);
  const taken = [...(all.data ?? []).map((item) => item.id), ...items.map((item) => item.id)];

  return (
    <section aria-labelledby="subtasks-title" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="subtasks-title" className="m-0 text-sm font-semibold">
          {t("Подзадачи · {n}", { n: summary.total })}
        </h2>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={view}
          onValueChange={pick}
          aria-label={t("Вид подзадач")}
          className="ml-auto"
        >
          <ToggleGroupItem value="list" className="text-xs">
            {t("Список")}
          </ToggleGroupItem>
          <ToggleGroupItem value="board" className="text-xs">
            {t("Доска")}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      <EpicProgress summary={summary} cost={subs.data ? cost : undefined} />
      {task.swarm ? <Swarm pid={pid} id={task.id} stats={task.swarm} items={items} /> : null}
      {subs.isError && !subs.data ? (
        <ErrorState error={subs.error} title={t("Не удалось загрузить подзадачи:")} onRetry={() => void subs.refetch()} />
      ) : !subs.data ? (
        <LoadingState rows={2} />
      ) : items.length === 0 ? (
        <p className="m-0 text-ui text-muted-foreground">{t("Подзадач нет")}</p>
      ) : view === "list" ? (
        <SubtaskList pid={pid} items={items} />
      ) : (
        <div className="flex h-[28rem] min-w-0 flex-col">
          <BoardRow
            columns={BOARD_COLUMNS}
            tasks={items}
            allTasks={all.data ?? items}
            pid={pid}
            live={new Set()}
            handlers={handlers}
            bySprint={false}
          />
        </div>
      )}
      <AddSubtask pid={pid} parent={task} taken={taken} />
      {dialogs}
    </section>
  );
}

/** Отказ закрыть родителя: текст сервиса, id неготовых подзадач — ссылками. «незакрытые подзадачи» — дословно из ответа сервиса. */
export function CloseRefusal({ pid, error }: { pid: number; error: unknown }) {
  const message = error instanceof Error ? error.message : "";
  const at = message.indexOf("незакрытые подзадачи");
  if (at < 0) return null;
  const ids = [...message.slice(at).matchAll(/SPR-\d+-[A-Z]+-[A-Z0-9_]+/g)].map((m) => m[0]);
  if (ids.length === 0) return null;
  return (
    <div role="alert" className="rounded-md border border-warning/60 bg-warning/10 p-2.5 text-sm text-foreground">
      <p className="m-0">{t("Задачу нельзя закрыть, пока не готовы подзадачи:")}</p>
      <ul className="m-0 mt-1 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
        {ids.map((id) => (
          <li key={id}>
            <Link to={taskUrl(pid, id)} className="font-mono text-xs">
              {id}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
