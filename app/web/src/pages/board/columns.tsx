import { Fragment, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { CheckIcon, MoreHorizontalIcon } from "lucide-react";
import type { Task, TaskStatus, TaskWaiting } from "@sheberhana/shared";
import { isHumanTask } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AreaBadge, ComplexityBadge, IconButton, IncompleteBadge, PersonBadge, incompleteInfo, PriorityBadge, notifyError, notifyOk } from "@/components/app";
import { STATUS_LABEL, ago, money, parseTime, tokens } from "../../format.ts";
import { StartError } from "../task/start.tsx";
import { RunStepLine, runStepOf } from "./run-step.tsx";
import { useOpenTaskPanel } from "../task/panel-navigation.tsx";
import { PrBadge } from "./pr.tsx";
import { WaitWhy, waitKey } from "./WaitWhy.tsx";
import { HumanBadge } from "../task/human/HumanFields.tsx";
import { EpicCard, epicKey, type Epic } from "./epic.tsx";

export const BOARD_COLUMNS: TaskStatus[] = ["draft", "new", "work", "review", "hold", "done"];

/** Сколько готовых задач видно сразу и сколько добавляет «Показать ещё». */
export const DONE_FIRST = 10;
export const DONE_MORE = 50;

/** Порядок как в `board.py`: `done` — свежие сверху, остальные — по приоритету, затем ID. */
export function sortColumn(status: TaskStatus, list: Task[]): Task[] {
  const out = list.slice();
  if (status === "done") {
    out.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.id.localeCompare(b.id)));
  } else {
    out.sort((a, b) => a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id));
  }
  return out;
}

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

// ---------- переходы ----------

/** Переходы с доски: подготовка, запуск исполнителя, пауза и снятие с паузы. */
export type MoveKind = "ready" | "hold" | "resume" | "start";

const HOLDABLE: TaskStatus[] = ["draft", "new", "work", "review"];

export function moveKind(from: TaskStatus, to: TaskStatus): MoveKind | null {
  if ((from === "new" || from === "draft") && to === "work") return "start";
  if (from === "draft" && to === "new") return "ready";
  if (HOLDABLE.includes(from) && to === "hold") return "hold";
  if (from === "hold" && to === "new") return "resume";
  return null;
}

/** Колонки, куда можно перенести задачу из статуса `from`. */
export function moveTargets(from: TaskStatus): TaskStatus[] {
  return BOARD_COLUMNS.filter((to) => moveKind(from, to) !== null);
}

const MOVE_LABEL: Record<MoveKind, string> = { ready: t("В новые"), hold: t("На паузу"), resume: t("Снять с паузы"), start: t("В работу") };

export type ActionKind = "merge";
export type Action = { kind: ActionKind; task: Task } | null;

/** Обработчики действий; без них карточка только ведёт к задаче. */
export interface BoardHandlers {
  onMove: (task: Task, to: TaskStatus) => void;
  onAction: (a: Action) => void;
  /** «Запустить сейчас»: исполнитель на одну задачу из «Новых». */
  onStart: (task: Task) => void;
  /** Причина, почему последний запуск этой задачи не удался; `null` — показывать нечего. */
  startError: (task: Task) => unknown;
  isStarting?: (task: Task) => boolean;
}

/** Плашка-подпись: мелкая, без рамки. */
function Tag({ tone, title, children }: { tone?: "ok" | "warn" | "muted"; title?: string; children: ReactNode }) {
  const color = tone === "ok" ? "text-success" : tone === "warn" ? "text-warning" : "text-muted-foreground";
  return (
    <Badge variant="outline" data-tone={tone} title={title} className={`px-1.5 font-normal ${color}`}>
      {children}
    </Badge>
  );
}

// ---------- меню карточки ----------

function TaskMenu({
  pid,
  task,
  handlers,
  open,
  onOpenChange,
}: {
  pid: number;
  task: Task;
  handlers: BoardHandlers;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const navigate = useNavigate();
  const openPanel = useOpenTaskPanel();
  const targets = moveTargets(task.status);
  async function copyId() {
    try {
      await navigator.clipboard.writeText(task.id);
      notifyOk(t("ID скопирован"), task.id);
    } catch (e) {
      notifyError(e, t("Не удалось скопировать ID"));
    }
  }
  const canMerge = task.status === "done" && !task.merged;
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton
          label={t("Действия с задачей {id}", { id: task.id })}
          icon={<MoreHorizontalIcon aria-hidden="true" />}
          size="icon-sm"
          className="relative z-10 -my-1 -mr-1 size-6 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
          onClick={(e) => e.stopPropagation()}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuItem onSelect={() => openPanel(taskUrl(pid, task.id))}>{t("Открыть")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate(`${taskUrl(pid, task.id)}/edit`)}>{t("Править")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void copyId()}>{t("Скопировать ID")}</DropdownMenuItem>
        {task.status === "new" ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => handlers.onStart(task)}>{t("Запустить сейчас")}</DropdownMenuItem>
          </>
        ) : null}
        {targets.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label={t("Переместить в…")}>
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t("Переместить в…")}</DropdownMenuLabel>
              {targets.map((to) => (
                <DropdownMenuItem key={to} onSelect={() => handlers.onMove(task, to)}>
                  {MOVE_LABEL[moveKind(task.status, to)!]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        ) : null}
        {canMerge ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => handlers.onAction({ kind: "merge", task })}>{t("Влить")}</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------- карточка ----------

/** Сколько задача в работе — по времени последнего изменения (взятие в работу его обновляет). */
function inWorkFor(updated: string, now = new Date()): string | null {
  const at = parseTime(updated).getTime();
  if (Number.isNaN(at)) return null;
  const min = Math.max(0, Math.floor((now.getTime() - at) / 60000));
  if (min < 60) return t("{n} мин", { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("{n} ч", { n: h });
  return t("{n} дн", { n: Math.floor(h / 24) });
}

export interface CardProps {
  pid: number;
  task: Task;
  live: Set<string>;
  /** Метка проекта на карточке (общая доска). */
  project?: string;
  /** Ключи `проект/ID` готовых задач: такие зависимости уже не ждут. */
  finished?: Set<string>;
  /** Почему новые задачи не стартуют, по ключу `проект/ID` — из сервиса (`GET /api/projects/:pid/waiting`). */
  waits?: Map<string, TaskWaiting>;
  handlers?: BoardHandlers;
  onDragStart?: (task: Task) => void;
  onDragEnd?: () => void;
}

export function BoardTaskCard({ pid, task, live, project, finished, waits, handlers, onDragStart, onDragEnd }: CardProps) {
  const openPanel = useOpenTaskPanel();
  function open(e: MouseEvent<HTMLAnchorElement>) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    openPanel(taskUrl(pid, task.id));
  }
  const { status } = task;
  const [menuOpen, setMenuOpen] = useState(false);
  const starting = handlers?.isStarting?.(task) ?? false;
  const menu = handlers && !starting ? <TaskMenu pid={pid} task={task} handlers={handlers} open={menuOpen} onOpenChange={setMenuOpen} /> : null;
  const draggable = !!handlers && !starting && moveTargets(status).length > 0;

  const linkCls =
    "min-w-0 break-words font-medium text-foreground! no-underline outline-none leading-snug after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring";
  const cardCls = cn(
    "group relative flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-card-foreground shadow-sm hover:border-muted-foreground/40 hover:shadow-md focus-within:border-ring motion-safe:transition-[border-color,box-shadow]",
    draggable && "cursor-grab active:cursor-grabbing",
  );
  const liProps = {
    "data-task": task.id,
    className: cardCls,
    draggable: draggable || undefined,
    onDragStart: draggable
      ? (e: DragEvent<HTMLLIElement>) => {
          e.dataTransfer?.setData("text/plain", task.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
          onDragStart?.(task);
        }
      : undefined,
    onDragEnd: draggable ? () => onDragEnd?.() : undefined,
    onContextMenu: handlers
      ? (e: MouseEvent<HTMLLIElement>) => {
          e.preventDefault();
          setMenuOpen(true);
        }
      : undefined,
  };
  const kids = task.children && task.children.total > 0 ? task.children : null;
  const idEl = (
    <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
      <span title={task.id} className="min-w-0 font-mono break-all">
        {task.id}
      </span>
      {kids ? (
        <span
          data-children
          title={t("Подзадач сделано: {done} из {total}", { done: kids.done, total: kids.total })}
          className="shrink-0 rounded-sm bg-muted-foreground/15 px-1 font-sans tabular-nums"
        >
          {kids.done}/{kids.total}
        </span>
      ) : null}
      {task.parent_id ? (
        <span data-parent title={t("Часть задачи {id}", { id: task.parent_id })} className="min-w-0 break-all opacity-70">
          ↑ {task.parent_id}
        </span>
      ) : null}
    </span>
  );

  if (status === "done") {
    return (
      <li {...liProps}>
        <div className="flex min-w-0 items-start gap-2">
          <Link data-panel-task onClick={open} to={taskUrl(pid, task.id)} className={`${linkCls} flex-1 break-words`}>
            {task.title}
          </Link>
          {menu}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1">{idEl}</span>
          <PrBadge task={task} />
          {task.merged ? (
            <span role="img" aria-label={t("влита")} title={t("влита")} className="inline-flex shrink-0 text-success">
              <CheckIcon aria-hidden="true" className="size-3.5" />
            </span>
          ) : (
            <Tag tone="warn">{t("не влита")}</Tag>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap gap-1">
          {project ? <Tag>{project}</Tag> : null}
          <AreaBadge area={task.area} />
          <PriorityBadge priority={task.priority} />
        </div>
      </li>
    );
  }

  const chips: ReactNode[] = [];
  if (project) chips.push(<Tag key="project">{project}</Tag>);
  chips.push(<AreaBadge key="area" area={task.area} />);
  chips.push(
    <PriorityBadge
      key="p"
      priority={task.priority}
      className={task.priority === "P1" ? "border-warning/60 font-semibold text-warning" : undefined}
    />,
  );
  if (task.complexity === "easy" || task.complexity === "hard") {
    chips.push(<ComplexityBadge key="cx" level={task.complexity} auto={task.complexity_auto} />);
  }
  if (isHumanTask(task)) chips.push(<HumanBadge key="human" />);
  if (task.owner) chips.push(<PersonBadge key="owner" name={task.owner} live={status === "work" && live.has(task.owner)} />);
  if (status === "new" && task.estimate_min !== undefined) {
    chips.push(
      <span
        key="est"
        data-part="estimate"
        title={t("Оценка lead: {n} мин работы исполнителя", { n: task.estimate_min })}
        className="self-center text-[11px] text-muted-foreground tabular-nums"
      >
        {t("~{n} мин", { n: task.estimate_min })}
      </span>,
    );
  }

  const state: ReactNode[] = [];
  if (task.pr_number) state.push(<PrBadge key="pr" task={task} />);
  if (status === "review") {
    state.push(
      task.reviewer ? (
        <PersonBadge key="rev" name={t("проверяет: {name}", { name: task.reviewer })} live={live.has(task.reviewer)} />
      ) : (
        <Tag key="rev" tone="warn">{t("ждёт проверки")}</Tag>
      ),
    );
  }
  // незаполненная карточка: видно, почему её никто не берёт; в работе и дальше уже не важно
  const incomplete = !isHumanTask(task) && (status === "draft" || status === "new" || status === "hold") ? incompleteInfo(task.scope, task.incomplete) : null;
  if (incomplete) state.push(<IncompleteBadge key="incomplete" info={incomplete} />);
  if (task.returns > 0) state.push(<Tag key="ret" tone="warn">{t("возвратов: {n}", { n: task.returns })}</Tag>);

  const spend = [task.tokens > 0 ? t("{n} ток.", { n: tokens(task.tokens) }) : null, task.cost > 0 ? money(task.cost) : null].filter(Boolean);
  const spendTitle = [task.model, task.engine].filter(Boolean).join(" · ");
  // новая задача: причина ожидания словами сервиса вместо счётчика зависимостей
  const why = status === "new" ? waits?.get(waitKey(task.project_id, task.id)) : undefined;
  const waiting = status === "work" || why ? [] : task.depends_on.filter((d) => !finished?.has(`${task.project_id}/${d}`));
  const reason = status === "hold" && task.hold_reason ? task.hold_reason.split("\n").find((l) => l.trim()) ?? "" : "";
  const workFor = status === "work" ? inWorkFor(task.updated) : null;
  // последний шаг агента — только пока задача в работе
  const step = status === "work" ? runStepOf(task) : undefined;

  return (
    <li {...liProps}>
      <div className="flex min-w-0 items-start gap-2">
        <Link data-panel-task onClick={open} to={taskUrl(pid, task.id)} className={`${linkCls} flex-1 break-words`}>
          {task.title}
        </Link>
        {menu}
      </div>
      {step ? <RunStepLine step={step} /> : null}
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 flex-1">{idEl}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {starting ? t("запускается…") : workFor ? t("в работе {n}", { n: workFor }) : ago(task.updated)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap gap-1">{chips}</div>
      {state.length > 0 ? <div className="flex min-w-0 flex-wrap gap-1">{state}</div> : null}
      {reason ? (
        <p
          title={task.hold_reason}
          className="m-0 border-l-2 pl-2 text-xs break-words text-muted-foreground"
          style={{ borderColor: "var(--color-status-hold)" }}
        >
          {reason}
        </p>
      ) : null}
      {why ? <WaitWhy pid={pid} why={why} /> : null}
      {waiting.length > 0 ? (
        <p title={waiting.join(", ")} className="m-0 text-xs break-words text-muted-foreground">
          {t("ждёт: {n}", { n: waiting.length })}
        </p>
      ) : null}
      {spend.length > 0 ? (
        <p title={spendTitle || undefined} className="m-0 truncate text-[11px] text-muted-foreground tabular-nums">
          {spend.join(" · ")}
        </p>
      ) : null}
      {(status === "new" || status === "draft") && handlers ? <StartError compact pid={pid} id={task.id} error={handlers.startError(task)} /> : null}
    </li>
  );
}

// ---------- колонка ----------

/** Подсветка колонки во время перетаскивания: `ok` — сюда можно, `no` — нельзя. */
export type DropState = "ok" | "no" | null;

export interface ColumnProps extends Omit<CardProps, "task" | "project" | "pid" | "onDragStart" | "onDragEnd"> {
  status: TaskStatus;
  tasks: Task[];
  pid?: number;
  /** Общая доска: проект берётся из задачи (`project_id`), на карточке его имя. */
  projectName?: (pid: number) => string;
  /** Подзаголовки спринтов внутри колонки, новые сверху. */
  bySprint?: boolean;
  drop?: DropState;
  /** Узкий экран: колонка выбрана переключателем, остальные скрыты. */
  active?: boolean;
  /** Строка под заголовком колонки (над «В работе» — загрузка машины). */
  note?: ReactNode;
  onDragStart?: (task: Task) => void;
  onDragEnd?: () => void;
  onDrop?: (status: TaskStatus) => void;
  /** Большие задачи по ключу `проект/ID`: такая карточка рисуется с прогрессом подзадач. */
  epics?: Map<string, Epic>;
}

function columnSum(status: TaskStatus, tasks: Task[]): string | null {
  if (status !== "work" && status !== "done") return null;
  return money(tasks.reduce((s, t) => s + (t.cost || 0), 0));
}

export function BoardColumn({ status, tasks, projectName, bySprint, drop = null, active = true, note, onDragStart, onDragEnd, onDrop, epics, ...card }: ColumnProps) {
  const sorted = sortColumn(status, tasks);
  const headId = `board-col-${status}`;
  const [limit, setLimit] = useState(DONE_FIRST);
  // колонки всегда открыты, и пустые тоже: доска видна целиком, ничего не спрятано
  const empty = sorted.length === 0;
  const sum = columnSum(status, sorted);

  const dropProps = {
    "data-drop": drop ?? undefined,
    onDragOver: (e: DragEvent) => {
      if (drop === "ok") {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      }
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      if (drop === "ok") onDrop?.(status);
    },
  };
  const tone = cn(
    "rounded-xl bg-muted/45 ring-1 ring-border/60 ring-inset motion-safe:transition-[opacity,box-shadow]",
    drop === "ok" && "ring-2 ring-primary/60",
    drop === "no" && "opacity-40",
  );
  const dot = <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ background: `var(--color-status-${status})` }} />;

  const visible = status === "done" ? sorted.slice(0, limit) : sorted;
  const rest = sorted.length - visible.length;
  const groups: [number | null, Task[]][] = [];
  if (bySprint) {
    const bySp = new Map<number, Task[]>();
    for (const t of visible) bySp.set(t.sprint, [...(bySp.get(t.sprint) ?? []), t]);
    for (const sp of [...bySp.keys()].sort((a, b) => b - a)) groups.push([sp, bySp.get(sp)!]);
  } else {
    groups.push([null, visible]);
  }

  const headInner = (
    <>
      {dot}
      <span data-col-name className="min-w-0 truncate">{STATUS_LABEL[status]}</span>
      <span className="shrink-0 font-normal text-muted-foreground tabular-nums">{sorted.length}</span>
      {sum ? (
        <span className="ml-auto shrink-0 font-normal text-muted-foreground tabular-nums" title={t("расход")}>
          {sum}
        </span>
      ) : null}
    </>
  );
  const headCls = "flex w-full items-center gap-2 px-3 py-2.5";

  return (
    <section
      aria-label={STATUS_LABEL[status]}
      data-status={status}
      data-active={active ? "true" : "false"}
      className={cn(
        // pb-20: плавающая кнопка «Автоплей» не закрывает последнюю карточку
        "flex min-h-0 max-w-96 min-w-52 flex-1 basis-0 snap-start flex-col overflow-y-auto pb-20 max-sm:min-w-full",
        !active && "max-sm:hidden",
        tone,
      )}
      {...dropProps}
    >
      <h3 id={headId} className="sticky top-0 z-20 m-0 rounded-t-xl bg-muted/95 text-[13px] font-semibold text-foreground backdrop-blur">
        <span className={headCls}>{headInner}</span>
      </h3>
      {note}
      {empty ? (
        <p className="m-0 px-3 py-2 text-xs text-muted-foreground">{t("пусто")}</p>
      ) : (
        <ul aria-labelledby={headId} className="m-0 flex list-none flex-col gap-2 p-2 pt-0">
          {groups.map(([sp, list]) => (
            <Fragment key={sp ?? "all"}>
              {sp !== null ? (
                <li role="presentation" data-sprint={sp} className="px-1 pt-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  {t("Спринт {n}", { n: sp })}
                </li>
              ) : null}
              {list.map((t) => {
                const epic = epics?.get(epicKey(t));
                const pid = projectName ? t.project_id : (card.pid ?? t.project_id);
                return epic ? (
                  <EpicCard key={`${t.project_id}/${t.id}`} pid={pid} epic={epic} card={t} project={projectName?.(t.project_id)} />
                ) : (
                <BoardTaskCard
                  key={`${t.project_id}/${t.id}`}
                  task={t}
                  {...card}
                  pid={pid}
                  project={projectName?.(t.project_id)}
                  onDragStart={onDragStart}
                  onDragEnd={onDragEnd}
                />
                );
              })}
            </Fragment>
          ))}
        </ul>
      )}
      {rest > 0 ? (
        <div className="p-1.5 pt-0">
          <Button variant="ghost" size="sm" className="w-full" onClick={() => setLimit((n) => n + DONE_MORE)}>
            {t("Показать ещё {n}", { n: Math.min(DONE_MORE, rest) })}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
