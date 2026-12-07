import { useState, type MouseEvent } from "react";
import { Link } from "react-router";
import { ChevronDownIcon } from "lucide-react";
import type { Task, TaskStatus } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { StatusBadge, TaskId } from "@/components/app";
import { money } from "../../format.ts";
import { t } from "@/i18n";
import { useOpenTaskPanel } from "../task/panel-navigation.tsx";

// ---------- правило: прогресс и колонка большой задачи ----------

/** Задача, которую ждут больше всего заблокированных подзадач. */
export interface EpicBlocker {
  id: string;
  count: number;
}

/** Сводка по подзадачам большой задачи. */
export interface EpicSummary {
  total: number;
  /** Влиты: готовы и влиты, либо уже в архиве. */
  merged: number;
  work: number;
  review: number;
  hold: number;
  /** Готовы к запуску: `new` без невыполненных зависимостей. */
  ready: number;
  /** Ждут других: `new` или `draft` с хотя бы одной невыполненной зависимостью. */
  blocked: number;
  /** Ждут: все черновики и новые, как раньше (`ready + blocked` плюс черновики без невыполненных зависимостей). */
  waiting: number;
  /** Задача, которую ждут больше всего подзадач (`null`, если заблокированных нет). */
  blocker: EpicBlocker | null;
  /** Расход подзадач (без самого родителя). */
  cost: number;
  /** Колонка родителя на доске. */
  column: Extract<TaskStatus, "work" | "done" | "new">;
}

type SummaryTask = Pick<Task, "status" | "merged" | "cost"> & Partial<Pick<Task, "id" | "project_id" | "depends_on">>;
type DepTask = Pick<Task, "status" | "merged"> & Partial<Pick<Task, "id" | "project_id">>;

const isMerged = (t: Pick<Task, "status" | "merged">) => (t.status === "done" && !!t.merged) || t.status === "old";

function indexDeps(pool: readonly DepTask[]) {
  const byProj = new Map<string, DepTask>();
  const byNoProj = new Map<string, DepTask>();
  const byAnyId = new Map<string, DepTask>();
  for (const t of pool) {
    if (!t.id) continue;
    if (t.project_id !== undefined) byProj.set(`${t.project_id}/${t.id}`, t);
    else byNoProj.set(t.id, t);
    if (!byAnyId.has(t.id)) byAnyId.set(t.id, t);
  }
  return (task: Pick<SummaryTask, "project_id">, depId: string): DepTask | undefined =>
    task.project_id !== undefined ? (byProj.get(`${task.project_id}/${depId}`) ?? byNoProj.get(depId)) : byAnyId.get(depId);
}

/**
 * Колонка родителя — по самой «живой» подзадаче: есть в работе → «В работе»,
 * все влиты → «Готово», иначе «Очередь» (колонка «Новые»). Пауза — пометка на карточке, не колонка.
 */
export function epicSummary(children: SummaryTask[], all?: readonly DepTask[]): EpicSummary {
  const s = { total: children.length, merged: 0, work: 0, review: 0, hold: 0, ready: 0, blocked: 0, waiting: 0, cost: 0 };
  const findDep = indexDeps(all ?? children);
  const waitedBy = new Map<string, number>();

  for (const t of children) {
    if (isMerged(t)) s.merged++;
    if (t.status === "work") s.work++;
    else if (t.status === "review") s.review++;
    else if (t.status === "hold") s.hold++;
    else if (t.status === "new" || t.status === "draft") {
      s.waiting++;
      const unmet: string[] = [];
      if (t.depends_on && t.depends_on.length > 0) {
        for (const depId of new Set(t.depends_on)) {
          const dep = findDep(t, depId);
          if (dep && !isMerged(dep)) unmet.push(depId);
        }
      }
      if (unmet.length > 0) {
        s.blocked++;
        for (const depId of unmet) waitedBy.set(depId, (waitedBy.get(depId) ?? 0) + 1);
      } else if (t.status === "new") {
        s.ready++;
      }
    }
    s.cost += t.cost || 0;
  }

  let blocker: EpicBlocker | null = null;
  for (const [id, count] of waitedBy) {
    if (!blocker || count > blocker.count || (count === blocker.count && id.localeCompare(blocker.id) < 0)) {
      blocker = { id, count };
    }
  }

  const column = s.work > 0 ? "work" : s.total > 0 && s.merged === s.total ? "done" : "new";
  return { ...s, blocker, column };
}

export interface Epic {
  parent: Task;
  children: Task[];
  summary: EpicSummary;
}

export const epicKey = (t: Pick<Task, "project_id" | "id">) => `${t.project_id}/${t.id}`;

/**
 * Группировка доски: подзадачи, чей родитель есть в списке, прячутся в карточку родителя.
 * `all` — все задачи (по ним считается прогресс), `shown` — прошедшие фильтры.
 * Родитель попадает на доску, если прошёл фильтры он сам или хотя бы одна его подзадача;
 * его статус в `cards` подменён колонкой по правилу, а расход — суммой с подзадачами.
 */
export function groupEpics(all: Task[], shown: Task[]): { cards: Task[]; epics: Map<string, Epic> } {
  const byKey = new Map<string, Task>();
  for (const t of all) byKey.set(epicKey(t), t);
  const kids = new Map<string, Task[]>();
  for (const t of all) {
    if (!t.parent_id) continue;
    const pk = `${t.project_id}/${t.parent_id}`;
    if (!byKey.has(pk) || pk === epicKey(t)) continue;
    kids.set(pk, [...(kids.get(pk) ?? []), t]);
  }
  const epics = new Map<string, Epic>();
  for (const [pk, children] of kids) {
    const parent = byKey.get(pk)!;
    epics.set(pk, { parent, children: children.slice().sort((a, b) => a.id.localeCompare(b.id)), summary: epicSummary(children, all) });
  }

  const cards: Task[] = [];
  const placed = new Set<string>();
  const place = (e: Epic) => {
    const k = epicKey(e.parent);
    if (placed.has(k)) return;
    placed.add(k);
    cards.push({ ...e.parent, status: e.summary.column, cost: (e.parent.cost || 0) + e.summary.cost });
  };
  for (const t of shown) {
    const own = epics.get(epicKey(t));
    if (own) {
      place(own);
      continue;
    }
    const up = t.parent_id ? epics.get(`${t.project_id}/${t.parent_id}`) : undefined;
    if (up) place(up);
    else cards.push(t);
  }
  return { cards, epics };
}

// ---------- свёрнутость (localStorage) ----------

const OPEN_KEY = "sheberhana.board.epics.open";

function readOpen(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Раскрыта ли карточка большой задачи; выбор переживает перезагрузку. */
export function useEpicOpen(key: string): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(() => readOpen().includes(key));
  function set(v: boolean) {
    setOpen(v);
    try {
      const rest = readOpen().filter((k) => k !== key);
      localStorage.setItem(OPEN_KEY, JSON.stringify(v ? [...rest, key] : rest));
    } catch {
      // хранилище недоступно — выбор живёт до перезагрузки
    }
  }
  return [open, set];
}

// ---------- прогресс ----------

/** Полоса прогресса «сделано из всего» на цветах темы. */
export function ProgressBar({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div
      role="progressbar"
      aria-label={t("Прогресс подзадач")}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div className="h-full rounded-full bg-primary motion-safe:transition-[width]" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** «влито N из M», полоса и счётчики по статусам подзадач; общий для доски и страницы задачи. */
export function EpicProgress({ summary, cost }: { summary: EpicSummary; cost?: number }) {
  const s = summary;
  const counters: { key: string; text: string; title?: string; warn?: boolean; wrap?: boolean }[] = [];
  if (s.work > 0) counters.push({ key: "work", text: t("идут параллельно {n}", { n: s.work }) });
  if (s.review > 0) counters.push({ key: "review", text: t("на проверке {n}", { n: s.review }) });
  if (s.hold > 0) counters.push({ key: "hold", text: t("на паузе {n}", { n: s.hold }), warn: true });
  if (s.ready > 0) counters.push({ key: "ready", text: t("готовы {n}", { n: s.ready }) });
  if (s.blocked > 0) counters.push({ key: "blocked", text: t("ждут других {n}", { n: s.blocked }) });
  if (s.blocker) {
    counters.push({
      key: "blocker",
      text: t("держит {id}", { id: s.blocker.id }),
      title: t("ждут {n} подзадач", { n: s.blocker.count }),
      wrap: true,
    });
  }
  return (
    <div data-epic-progress className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-baseline gap-2 text-xs">
        <span data-merged className="font-medium text-foreground tabular-nums">
          {t("влито {merged} из {total}", { merged: s.merged, total: s.total })}
        </span>
        {cost !== undefined && cost > 0 ? (
          <span title={t("расход подзадач и самой задачи")} className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {money(cost)}
          </span>
        ) : null}
      </div>
      <ProgressBar done={s.merged} total={s.total} />
      {counters.length > 0 ? (
        <ul aria-label={t("Подзадачи по статусам")} className="m-0 flex list-none flex-wrap gap-x-2 gap-y-0.5 p-0 text-[11px] text-muted-foreground tabular-nums">
          {counters.map((c) => (
            <li
              key={c.key}
              data-count={c.key}
              title={c.title}
              className={cn(c.warn && "font-medium text-warning", c.wrap && "min-w-0 break-all")}
            >
              {c.text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---------- карточка ----------

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

/** Карточка большой задачи на доске: прогресс, счётчики, расход; подзадачи раскрываются внутри. */
export function EpicCard({ pid, epic, card, project }: { pid: number; epic: Epic; card: Task; project?: string }) {
  const openPanel = useOpenTaskPanel();
  const { parent, children, summary } = epic;
  const [open, setOpen] = useEpicOpen(epicKey(parent));
  const listId = `epic-${parent.project_id}-${parent.id}`;
  function go(e: MouseEvent<HTMLAnchorElement>, id: string) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    openPanel(taskUrl(pid, id));
  }
  return (
    <li
      data-task={parent.id}
      data-epic
      data-paused={summary.hold > 0 ? "true" : undefined}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-card-foreground shadow-sm hover:border-muted-foreground/40 hover:shadow-md focus-within:border-ring motion-safe:transition-[border-color,box-shadow]",
        summary.hold > 0 && "border-l-4 border-l-warning",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Link
          data-panel-task
          onClick={(e) => go(e, parent.id)}
          to={taskUrl(pid, parent.id)}
          className="min-w-0 flex-1 font-medium leading-snug break-words text-foreground! no-underline"
        >
          {parent.title}
        </Link>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={open ? t("Свернуть подзадачи {id}", { id: parent.id }) : t("Показать подзадачи {id}", { id: parent.id })}
          title={open ? t("Свернуть подзадачи") : t("Показать подзадачи")}
          onClick={() => setOpen(!open)}
          className="-my-1 -mr-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDownIcon aria-hidden="true" className={cn("size-4 motion-safe:transition-transform", open && "rotate-180")} />
        </button>
      </div>
      <div className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
        <span title={parent.id} className="min-w-0 font-mono break-all">
          {parent.id}
        </span>
        <span className="shrink-0">{`· ${t("подзадач {n}", { n: summary.total })}`}</span>
        {project ? <span className="ml-auto shrink-0 truncate">{project}</span> : null}
      </div>
      <EpicProgress summary={summary} cost={card.cost} />
      {open ? (
        <ul id={listId} aria-label={t("Подзадачи {id}", { id: parent.id })} className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
          {children.map((sub) => (
            <li key={sub.id} data-subtask={sub.id} className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs">
              <StatusBadge status={sub.status} className="shrink-0" />
              <Link
                onClick={(e) => go(e, sub.id)}
                to={taskUrl(pid, sub.id)}
                title={sub.id}
                className="min-w-0 flex-1 break-words text-foreground! no-underline hover:underline"
              >
                {sub.title}
              </Link>
              {sub.owner ? <span className="max-w-24 shrink-0 truncate text-muted-foreground">{sub.owner}</span> : null}
              <TaskId id={sub.id} className="max-2xl:hidden" />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
