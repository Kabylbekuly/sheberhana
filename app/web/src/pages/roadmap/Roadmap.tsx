import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon, XIcon } from "lucide-react";
import type { RoadmapItem, RoadmapMilestoneNode, RoadmapStats, RoadmapTree, RoadmapVersionNode, Task } from "@sheberhana/shared";
import { ConfirmDialog, EmptyState, ErrorState, IconButton, LoadingState, StatusBadge, TaskId, notifyError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { t, tNodes } from "@/i18n";
import { deleteRoadmapItem, getRoadmap, listTasks, orderRoadmap, qk, setRoadmapTasks, updateRoadmapItem } from "../../api.ts";
import { money } from "../../format.ts";
import { useTaskPanelClick } from "../task/panel-navigation.tsx";
import { ImportDialog } from "./ImportDialog.tsx";
import { ItemForm, type ItemFormTarget } from "./ItemForm.tsx";
import { Changelog, ReleaseDialog } from "./ReleaseDialog.tsx";
import { TaskPicker } from "./TaskPicker.tsx";
import { RoadmapStatusBadge, plannedTasks, progressText, versionName } from "./labels.tsx";

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

type Open =
  | { kind: "form"; target: ItemFormTarget }
  | { kind: "tasks"; item: RoadmapMilestoneNode }
  | { kind: "release"; version: RoadmapVersionNode }
  | { kind: "delete"; item: RoadmapItem }
  | { kind: "import" }
  | null;

/** Полоса и подпись «сделано 7 из 12 · влито 5», справа расход. Полоса — доля готовых, тёмная часть — влитые. */
function Progress({ stats, label }: { stats: RoadmapStats; label: string }) {
  const share = (n: number) => (stats.total > 0 ? `${Math.round((n / stats.total) * 100)}%` : "0%");
  return (
    <div data-part="progress" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={stats.total}
        aria-valuenow={stats.done}
        aria-valuetext={progressText(stats)}
        className="relative h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-muted"
      >
        <div className="absolute inset-y-0 left-0 rounded-full bg-primary/40 motion-safe:transition-[width]" style={{ width: share(stats.done) }} />
        <div className="absolute inset-y-0 left-0 rounded-full bg-primary motion-safe:transition-[width]" style={{ width: share(stats.merged) }} />
      </div>
      <span data-part="progress-text">{progressText(stats)}</span>
      <span data-part="cost" title={t("Расход на задачи, включая архивные")}>
        {t("расход {cost}", { cost: money(stats.cost) })}
      </span>
    </div>
  );
}

function Due({ due }: { due: string | null }) {
  return due ? <span className="text-xs whitespace-nowrap text-muted-foreground">{t("срок {due}", { due })}</span> : null;
}

/** «Готово, когда» галочками; отметка сразу уходит на сервис. */
function DoneWhen({ pid, item }: { pid: number; item: RoadmapItem }) {
  const client = useQueryClient();
  const base = useId();
  const toggle = useMutation({
    mutationFn: (index: number) =>
      updateRoadmapItem(pid, item.id, { done_when: item.done_when.map((d, i) => (i === index ? { ...d, done: !d.done } : d)) }),
    onSuccess: () => client.invalidateQueries({ queryKey: qk.roadmap(pid) }),
    onError: (e) => notifyError(e, t("Отметка не сохранена")),
  });
  if (item.done_when.length === 0) return null;
  return (
    <div data-part="done-when" className="flex flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{t("Готово, когда")}</span>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {item.done_when.map((d, i) => (
          <li key={`${i}:${d.text}`} className="flex items-start gap-2 text-sm">
            <Checkbox id={`${base}-${i}`} className="mt-0.5" checked={d.done} disabled={toggle.isPending} onCheckedChange={() => toggle.mutate(i)} />
            <label htmlFor={`${base}-${i}`} className={d.done ? "cursor-pointer text-muted-foreground" : "cursor-pointer"}>
              {d.text}
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Задачи версии или вехи: ID, название (ссылка открывает панель задачи), статус; «Убрать» — пока версия не выпущена. */
function Tasks({
  pid,
  node,
  byId,
  loaded,
  locked,
}: {
  pid: number;
  node: RoadmapMilestoneNode;
  byId: Map<string, Task>;
  /** список задач проекта загружен: задача без записи в нём — не на доске; `null` — список не загрузился */
  loaded: boolean | null;
  locked: boolean;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: (id: string) => setRoadmapTasks(pid, node.id, node.tasks.filter((x) => x !== id)),
    onSuccess: async (_r, id) => {
      notifyOk(t("Задача убрана с карты"), id);
      await client.invalidateQueries({ queryKey: qk.roadmap(pid) });
    },
    onError: (e) => notifyError(e, t("Задача не убрана")),
  });
  if (node.tasks.length === 0) return <p className="m-0 text-sm text-muted-foreground">{t("Задач нет")}</p>;
  return (
    <ul data-part="tasks" className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
      {node.tasks.map((id) => {
        const task = byId.get(id);
        return (
          <li key={id} data-task={id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm">
            <TaskId id={id} className="whitespace-normal [overflow-wrap:anywhere]" />
            <Link to={taskUrl(pid, id)} className="min-w-0 flex-1 basis-40 underline-offset-4 [overflow-wrap:anywhere] hover:underline">
              {task?.title ?? id}
            </Link>
            {task ? (
              <span className="flex items-center gap-2">
                <StatusBadge status={task.status} />
                {task.merged ? <span className="text-xs text-muted-foreground">{t("влита")}</span> : null}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">{loaded === null ? "" : loaded ? t("нет на доске") : "…"}</span>
            )}
            {locked ? null : (
              <IconButton label={t("Убрать {id}", { id })} icon={<XIcon aria-hidden="true" />} disabled={remove.isPending} onClick={() => remove.mutate(id)} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Кнопки «Выше» и «Ниже» для версии или вехи среди соседей. */
function Mover({ name, index, count, busy, onMove }: { name: string; index: number; count: number; busy: boolean; onMove: (delta: -1 | 1) => void }) {
  if (count < 2) return null;
  return (
    <>
      <IconButton label={t("Выше: {name}", { name })} icon={<ArrowUpIcon aria-hidden="true" />} disabled={busy || index === 0} onClick={() => onMove(-1)} />
      <IconButton label={t("Ниже: {name}", { name })} icon={<ArrowDownIcon aria-hidden="true" />} disabled={busy || index === count - 1} onClick={() => onMove(1)} />
    </>
  );
}

/** `label` — полная подпись для экранного чтеца: «Добавить задачи в веху „…“». */
function AddTasks({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <Button variant="outline" size="sm" aria-label={label} onClick={onClick}>
      <PlusIcon aria-hidden="true" />
      {t("Добавить задачи")}
    </Button>
  );
}

interface Shared {
  pid: number;
  byId: Map<string, Task>;
  loaded: boolean | null;
  open: (o: Open) => void;
  move: (parent: number | null, ids: number[], index: number, delta: -1 | 1) => void;
  moving: boolean;
}

function Milestone({ m, index, version, s }: { m: RoadmapMilestoneNode; index: number; version: RoadmapVersionNode; s: Shared }) {
  const locked = version.status === "released";
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-milestone={m.id} className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h5 id={headingId} className="m-0 min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
          {m.title}
        </h5>
        {locked ? null : <RoadmapStatusBadge status={m.status} />}
        <Due due={m.due} />
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {locked ? null : (
            <AddTasks label={t("Добавить задачи в веху «{title}»", { title: m.title })} onClick={() => s.open({ kind: "tasks", item: m })} />
          )}
          <Mover
            name={t("веха «{title}»", { title: m.title })}
            index={index}
            count={version.milestones.length}
            busy={s.moving}
            onMove={(d) => s.move(version.id, version.milestones.map((x) => x.id), index, d)}
          />
          <IconButton
            label={t("Изменить веху «{title}»", { title: m.title })}
            icon={<PencilIcon aria-hidden="true" />}
            onClick={() => s.open({ kind: "form", target: { mode: "edit", item: m, locked } })}
          />
        </div>
      </div>
      {m.goal ? <p className="m-0 text-sm whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{m.goal}</p> : null}
      <Progress stats={m.stats} label={t("Прогресс вехи «{title}»", { title: m.title })} />
      <DoneWhen pid={s.pid} item={m} />
      <Tasks pid={s.pid} node={m} byId={s.byId} loaded={s.loaded} locked={locked} />
    </section>
  );
}

function Version({ v, index, count, ids, s }: { v: RoadmapVersionNode; index: number; count: number; ids: number[]; s: Shared }) {
  const released = v.status === "released";
  const headingId = useId();
  const name = versionName(v);
  return (
    <section aria-labelledby={headingId} data-version={v.key} className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 id={headingId} className="m-0 min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
          {name}
        </h3>
        <RoadmapStatusBadge status={v.status} />
        <Due due={v.due} />
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {released ? null : (
            <>
              <Button size="sm" aria-label={t("Выпустить {name}", { name })} onClick={() => s.open({ kind: "release", version: v })}>
                {t("Выпустить")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                aria-label={t("Новая веха в {name}", { name })}
                onClick={() => s.open({ kind: "form", target: { mode: "create", kind: "milestone", parent: v } })}
              >
                <PlusIcon aria-hidden="true" />
                {t("Веха")}
              </Button>
            </>
          )}
          <Mover name={name} index={index} count={count} busy={s.moving} onMove={(d) => s.move(null, ids, index, d)} />
          <IconButton
            label={t("Изменить {name}", { name })}
            icon={<PencilIcon aria-hidden="true" />}
            onClick={() => s.open({ kind: "form", target: { mode: "edit", item: v, locked: released } })}
          />
        </div>
      </div>
      {v.goal ? <p className="m-0 text-sm whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{v.goal}</p> : null}
      <Progress stats={v.stats} label={t("Прогресс {name}", { name })} />
      {released ? (
        <div data-part="release" className="flex min-w-0 flex-col gap-1.5 text-sm">
          <span>
            {tNodes("Выпущена {date} · тег {tag}", {
              date: v.released_at ?? "",
              tag: <code key="tag" className="font-mono text-xs">{v.tag ?? `v${v.key}`}</code>,
            })}
          </span>
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">{t("Список изменений")}</summary>
            <div className="mt-1.5">
              <Changelog text={v.changelog} tag={v.tag ?? `v${v.key}`} />
            </div>
          </details>
        </div>
      ) : null}
      <DoneWhen pid={s.pid} item={v} />
      {v.milestones.map((m, i) => (
        <Milestone key={m.id} m={m} index={i} version={v} s={s} />
      ))}
      {/* задачи версии вне вех; у выпущенной версии без таких задач группы нет */}
      {v.tasks.length > 0 || !released ? (
        <section aria-label={t("Задачи {name} вне вех", { name })} data-part="own-tasks" className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="m-0 text-xs font-medium text-muted-foreground">{v.milestones.length > 0 ? t("Задачи вне вех") : t("Задачи версии")}</h4>
            {released ? null : (
              <div className="ml-auto">
                <AddTasks label={t("Добавить задачи в {name}", { name })} onClick={() => s.open({ kind: "tasks", item: v })} />
              </div>
            )}
          </div>
          <Tasks pid={s.pid} node={v} byId={s.byId} loaded={s.loaded} locked={released} />
        </section>
      ) : null}
    </section>
  );
}

function Toolbar({ open, aside }: { open: (o: Open) => void; aside?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={() => open({ kind: "form", target: { mode: "create", kind: "version" } })}>
        <PlusIcon aria-hidden="true" />
        {t("Новая версия")}
      </Button>
      <Button variant="outline" size="sm" onClick={() => open({ kind: "import" })}>
        {t("Импорт из markdown")}
      </Button>
      {aside}
    </div>
  );
}

function Dialogs({ pid, open, close, tree, tasks, setOpen }: { pid: number; open: Open; close: () => void; tree?: RoadmapTree; tasks: UseQueryResult<Task[]>; setOpen: (o: Open) => void }) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: (item: RoadmapItem) => deleteRoadmapItem(pid, item.id),
    onSuccess: async (_r, item) => {
      notifyOk(item.kind === "version" ? t("Версия удалена") : t("Веха удалена"), item.kind === "version" ? `v${item.key}` : item.title);
      await client.invalidateQueries({ queryKey: qk.roadmap(pid) });
      close();
    },
  });
  if (!open) return null;
  if (open.kind === "import") return <ImportDialog pid={pid} onClose={close} />;
  if (open.kind === "release") return <ReleaseDialog pid={pid} version={open.version} tasks={tasks} onClose={close} />;
  if (open.kind === "tasks") {
    return (
      <TaskPicker pid={pid} item={open.item} current={open.item.tasks} planned={tree ? plannedTasks(tree) : new Set()} tasks={tasks} onClose={close} />
    );
  }
  if (open.kind === "form") {
    const target = open.target;
    return (
      <ItemForm
        pid={pid}
        target={target}
        onClose={close}
        onDelete={
          target.mode === "edit" && !target.locked
            ? (item) => {
                remove.reset();
                setOpen({ kind: "delete", item });
              }
            : undefined
        }
      />
    );
  }
  const item = open.item;
  return (
    <ConfirmDialog
      open
      danger
      title={
        item.kind === "version"
          ? t("Удалить версию v{key}?", { key: item.key })
          : t("Удалить веху «{title}»?", { title: item.title })
      }
      text={
        item.kind === "version"
          ? t("Версия и её вехи исчезнут с карты. Задачи останутся на доске, но окажутся вне карты.")
          : t("Веха исчезнет с карты. Её задачи останутся на доске, но окажутся вне карты.")
      }
      confirmLabel={t("Удалить")}
      busy={remove.isPending}
      error={remove.error}
      onConfirm={() => remove.mutate(item)}
      onClose={close}
    />
  );
}

/**
 * Вкладка «Дорожная карта» страницы «Проект»: версии сверху вниз с прогрессом и расходом, внутри — вехи и задачи.
 * Версии и вехи создаются, правятся и переставляются; задачи добавляются из невлитых; версия выпускается тегом.
 */
export function Roadmap({ pid }: { pid: number }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.roadmap(pid), queryFn: () => getRoadmap(pid) });
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const [open, setOpen] = useState<Open>(null);
  const onTaskClick = useTaskPanelClick();

  const order = useMutation({
    mutationFn: (v: { parent: number | null; ids: number[] }) => orderRoadmap(pid, { parent_id: v.parent, ids: v.ids }),
    onSuccess: (tree) => client.setQueryData(qk.roadmap(pid), tree),
    onError: (e) => notifyError(e, t("Порядок не изменён")),
  });
  function move(parent: number | null, ids: number[], index: number, delta: -1 | 1) {
    const to = index + delta;
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    [next[index], next[to]] = [next[to]!, next[index]!];
    order.mutate({ parent, ids: next });
  }

  if (!q.data) {
    if (q.isError) return <ErrorState error={q.error} title={t("Дорожная карта не загрузилась")} onRetry={() => void q.refetch()} />;
    return <LoadingState text={t("дорожная карта…")} />;
  }

  const versions = q.data.versions;
  const shared: Shared = {
    pid,
    byId: new Map((tasks.data ?? []).map((task) => [task.id, task])),
    loaded: tasks.isError ? null : tasks.data !== undefined,
    open: setOpen,
    move,
    moving: order.isPending,
  };
  const ids = versions.map((v) => v.id);
  // Окна стоят на одном месте и при пустой, и при заполненной карте: импорт в пустую карту не теряет окно с итогом.
  return (
    <div data-part="roadmap" className="flex min-w-0 flex-col gap-4" onClickCapture={onTaskClick}>
      <Dialogs pid={pid} open={open} close={() => setOpen(null)} tree={q.data} tasks={tasks} setOpen={setOpen} />
      {versions.length === 0 ? (
        <EmptyState
          title={t("Дорожной карты нет — создайте версию или импортируйте ROADMAP.md")}
          description={t("Версия собирает вехи и задачи; когда всё влито, её выпускают тегом со списком изменений.")}
          action={<Toolbar open={setOpen} />}
        />
      ) : (
        <>
          <Toolbar
            open={setOpen}
            aside={
              <span data-part="unplanned" className="ml-auto text-xs text-muted-foreground tabular-nums">
                {q.data.unplanned > 0 ? t("Вне карты задач: {n}", { n: q.data.unplanned }) : t("Все задачи проекта на карте")}
              </span>
            }
          />
          {tasks.isError ? (
            <p className="m-0 text-xs text-muted-foreground">{t("Названия и статусы задач не загрузились — показаны только ID.")}</p>
          ) : null}
          {versions.map((v, i) => (
            <Version key={v.id} v={v} index={i} count={versions.length} ids={ids} s={shared} />
          ))}
        </>
      )}
    </div>
  );
}
