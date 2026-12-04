import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useSearchParams } from "react-router";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { Task, TaskStatus, TaskWaiting } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SlidersHorizontalIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { COMPLEXITY_OPTIONS, ConfirmDialog, PromptDialog, notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { holdTask, merge, qk, readyTasks, resumeTask, startTask } from "../../api.ts";
import { STATUS_LABEL } from "../../format.ts";
import type { Epic } from "./epic.tsx";
import { BOARD_COLUMNS, BoardColumn, moveKind, moveTargets, type Action, type BoardHandlers, type DropState } from "./columns.tsx";

// ---------- настройки вида (localStorage) ----------

const PREF_KEY = "sheberhana.board.view";

export interface BoardPrefs {
  drafts: boolean;
  archive: boolean;
  bySprint: boolean;
  /** «Плоско»: подзадачи отдельными карточками, без карточек больших задач. */
  flat: boolean;
}
const DEFAULT_PREFS: BoardPrefs = { drafts: true, archive: false, bySprint: false, flat: false };

function readPrefs(): BoardPrefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<BoardPrefs>) : {};
    return {
      drafts: typeof v.drafts === "boolean" ? v.drafts : DEFAULT_PREFS.drafts,
      archive: typeof v.archive === "boolean" ? v.archive : DEFAULT_PREFS.archive,
      bySprint: typeof v.bySprint === "boolean" ? v.bySprint : DEFAULT_PREFS.bySprint,
      flat: typeof v.flat === "boolean" ? v.flat : DEFAULT_PREFS.flat,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** «Черновики», «Архив», «По спринтам» — запоминаются между заходами (общие для обеих досок). */
export function useBoardPrefs(): [BoardPrefs, (patch: Partial<BoardPrefs>) => void] {
  const [prefs, setPrefs] = useState(readPrefs);
  function update(patch: Partial<BoardPrefs>) {
    setPrefs((old) => {
      const next = { ...old, ...patch };
      try {
        localStorage.setItem(PREF_KEY, JSON.stringify(next));
      } catch {
        // хранилище недоступно — выбор живёт до перезагрузки
      }
      return next;
    });
  }
  return [prefs, update];
}

export function boardColumns(prefs: BoardPrefs): TaskStatus[] {
  const cols = prefs.drafts ? BOARD_COLUMNS : BOARD_COLUMNS.filter((s) => s !== "draft");
  return prefs.archive ? [...cols, "old"] : cols;
}

// ---------- фильтры (в адресе) ----------

const FILTER_KEYS = ["q", "project", "area", "owner", "complexity", "sprint"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
export type Filters = Record<FilterKey, string>;

export function useBoardFilters() {
  const [search, setSearch] = useSearchParams();
  const values = Object.fromEntries(FILTER_KEYS.map((k) => [k, search.get(k) ?? ""])) as Filters;
  function set(key: FilterKey, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next, { replace: true });
  }
  function reset() {
    const next = new URLSearchParams(search);
    for (const k of FILTER_KEYS) next.delete(k);
    setSearch(next, { replace: true });
  }
  const active = FILTER_KEYS.some((k) => values[k]);
  return { values, set, reset, active };
}

export function applyFilters(tasks: Task[], f: Filters): Task[] {
  const needle = f.q.trim().toLowerCase();
  return tasks.filter(
    (t) =>
      (!needle || t.id.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle)) &&
      (!f.project || String(t.project_id) === f.project) &&
      (!f.area || t.area === f.area) &&
      (!f.owner || t.owner === f.owner) &&
      (!f.complexity || (t.complexity ?? "normal") === f.complexity) &&
      (!f.sprint || String(t.sprint) === f.sprint),
  );
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <NativeSelect
      size="sm"
      aria-label={label}
      title={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={cn("max-w-36 text-xs", value && "border-primary/60 text-foreground", !value && "text-muted-foreground")}
    >
      {/* пустой выбор подписан названием фильтра — так строка короче */}
      <NativeSelectOption value="">{label}</NativeSelectOption>
      {options.map((o) => (
        <NativeSelectOption key={o.value} value={o.value}>
          {o.label}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

const uniq = <T,>(xs: T[]) => [...new Set(xs)];

/** Строка фильтров: поиск, выборы, число найденных, «Сбросить», переключатели вида. */
export function BoardToolbar({
  tasks,
  shownCount,
  draftCount,
  filters,
  prefs,
  setPrefs,
  searchRef,
  projects,
  flatToggle = false,
}: {
  /** Показать переключатель «Плоско»: большие задачи одной карточкой или все задачи отдельно. */
  flatToggle?: boolean;
  tasks: Task[];
  shownCount: number;
  draftCount: number;
  filters: ReturnType<typeof useBoardFilters>;
  prefs: BoardPrefs;
  setPrefs: (p: Partial<BoardPrefs>) => void;
  searchRef?: Ref<HTMLInputElement>;
  /** Общая доска: выбор проекта. */
  projects?: { value: string; label: string }[];
}) {
  const { values, set, reset, active } = filters;
  const areas = uniq(tasks.map((t) => t.area)).sort();
  const owners = uniq(tasks.map((t) => t.owner).filter((o): o is string => !!o)).sort();
  const sprints = uniq(tasks.map((t) => t.sprint)).sort((a, b) => b - a);
  const opt = (xs: (string | number)[]) => xs.map((x) => ({ value: String(x), label: String(x) }));
  return (
    <div role="search" aria-label={t("Фильтр задач")} className="flex shrink-0 items-center gap-2 max-sm:-mx-4 max-sm:overflow-x-auto max-sm:px-4 max-sm:pb-1 max-sm:[scrollbar-width:none] sm:flex-wrap [&>*]:shrink-0">
      <Input
        ref={searchRef}
        type="search"
        aria-label={t("Найти задачу")}
        placeholder={t("Найти по ID или названию…  /")}
        value={values.q}
        onChange={(e) => set("q", e.target.value)}
        className="h-7 w-44 text-xs"
      />
      {projects ? <Select label={t("Проект")} value={values.project} onChange={(v) => set("project", v)} options={projects} /> : null}
      <Select label={t("Область")} value={values.area} onChange={(v) => set("area", v)} options={opt(areas)} />
      <Select label={t("Исполнитель")} value={values.owner} onChange={(v) => set("owner", v)} options={opt(owners)} />
      <Select
        label={t("Сложность")}
        value={values.complexity}
        onChange={(v) => set("complexity", v)}
        options={COMPLEXITY_OPTIONS.map((o) => ({ value: o.value, label: String(o.label) }))}
      />
      <Select
        label={t("Спринт")}
        value={values.sprint}
        onChange={(v) => set("sprint", v)}
        options={sprints.map((s) => ({ value: String(s), label: t("Спринт {n}", { n: s }) }))}
      />
      <span aria-live="polite" className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {active ? t("найдено: {n}", { n: shownCount }) : t("задач: {n}", { n: shownCount })}
      </span>
      {active ? (
        <Button variant="ghost" size="sm" className="h-7" onClick={reset}>
          {t("Сбросить")}
        </Button>
      ) : null}
      {flatToggle ? (
        <Button
          variant={prefs.flat ? "secondary" : "outline"}
          size="sm"
          aria-pressed={prefs.flat}
          title={t("Все задачи отдельными карточками, без группировки подзадач")}
          onClick={() => setPrefs({ flat: !prefs.flat })}
          className="ml-auto h-7 text-xs"
        >
          {t("Плоско")}
        </Button>
      ) : null}
      <ViewMenu prefs={prefs} setPrefs={setPrefs} draftCount={draftCount} pushed={flatToggle} />
    </div>
  );
}

/** Меню «Вид»: что показывать на доске. Точка на кнопке — вид отличается от обычного. */
function ViewMenu({
  prefs,
  setPrefs,
  draftCount,
  pushed,
}: {
  prefs: BoardPrefs;
  setPrefs: (p: Partial<BoardPrefs>) => void;
  draftCount: number;
  /** Слева уже стоит кнопка, прижатая вправо. */
  pushed: boolean;
}) {
  // «Плоско» — отдельная кнопка рядом, в точку меню не входит
  const changed = (Object.keys(DEFAULT_PREFS) as (keyof BoardPrefs)[]).some((k) => k !== "flat" && prefs[k] !== DEFAULT_PREFS[k]);
  // меню не закрывается после выбора — можно переключить несколько пунктов подряд
  const keep = (e: Event) => e.preventDefault();
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className={cn("h-7 gap-1.5 text-xs", !pushed && "ml-auto")} aria-label={t("Вид")}>
          <SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
          {t("Вид")}
          {changed ? <span aria-hidden="true" data-view-changed className="size-1.5 rounded-full bg-primary" /> : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t("Показывать на доске")}</DropdownMenuLabel>
        <DropdownMenuCheckboxItem checked={prefs.drafts} onSelect={keep} onCheckedChange={(v) => setPrefs({ drafts: v })}>
          {t("Черновики")}
          <DropdownMenuShortcut className="tabular-nums">{draftCount}</DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem checked={prefs.archive} onSelect={keep} onCheckedChange={(v) => setPrefs({ archive: v })}>
          {t("Архив")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={prefs.bySprint} onSelect={keep} onCheckedChange={(v) => setPrefs({ bySprint: v })}>
          {t("Группировать по спринту")}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------- переходы и действия ----------

type MoveReq = { task: Task; to: TaskStatus; reason?: string };

/**
 * Переходы с доски: черновик → новые и снятие с паузы — сразу, пауза — через окно с причиной.
 * Карточка переезжает сразу; при ошибке возвращается, а сообщение сервиса показывается уведомлением.
 * `listKey` — ключ списка задач этой доски (для мгновенного переноса).
 */
export function useBoardActions(listKey: QueryKey, tasks?: Task[]) {
  const client = useQueryClient();
  const [holdFor, setHoldFor] = useState<Task | null>(null);
  const [action, setAction] = useState<Action>(null);

  async function refresh(task: Task) {
    await Promise.all([
      client.invalidateQueries({ queryKey: qk.tasks(task.project_id) }),
      client.invalidateQueries({ queryKey: qk.allTasks() }),
      client.invalidateQueries({ queryKey: qk.task(task.project_id, task.id) }),
    ]);
  }

  const move = useMutation({
    mutationFn: async ({ task, to, reason }: MoveReq) => {
      const kind = moveKind(task.status, to);
      const pid = task.project_id;
      if (kind === "ready") await readyTasks(pid, [task.id]);
      else if (kind === "resume") await resumeTask(pid, task.id);
      else if (kind === "hold") await holdTask(pid, task.id, reason ?? "");
      else throw new Error(t("такой переход недоступен"));
      return kind === "ready" ? t("Задача в новых") : kind === "resume" ? t("Пауза снята") : t("Задача на паузе");
    },
    onMutate: async ({ task, to }) => {
      await client.cancelQueries({ queryKey: listKey });
      const before = client.getQueryData<Task[]>(listKey);
      if (before) {
        client.setQueryData<Task[]>(
          listKey,
          before.map((t) => (t.project_id === task.project_id && t.id === task.id ? { ...t, status: to } : t)),
        );
      }
      return { before };
    },
    onError: (e, { task, reason }, ctx) => {
      if (ctx?.before) client.setQueryData(listKey, ctx.before);
      // ошибку паузы показывает окно; остальное — уведомлением
      if (reason === undefined) notifyError(e, t("Не удалось перенести {id}", { id: task.id }));
    },
    onSuccess: async (text, { task }) => {
      setHoldFor(null);
      notifyOk(text, task.id);
      await refresh(task);
    },
  });

  const mergeM = useMutation({
    mutationFn: async (task: Task) => {
      const results = await merge(task.project_id, task.id);
      const r = results.find((x) => x.id === task.id) ?? results[0];
      if (!r || r.result !== "merged") throw new Error(r?.message || t("задача не влита"));
    },
    onSuccess: async (_, task) => {
      setAction(null);
      notifyOk(t("Задача влита"), task.id);
      await refresh(task);
    },
  });

  // «Запустить сейчас»: причина отказа остаётся на карточке, пока задачу не запустят снова
  const startKey = (task: Task) => `${task.project_id}/${task.id}`;
  const [startErrors, setStartErrors] = useState<Record<string, unknown>>({});
  // Проекция для доски: ответ start ещё не означает, что исполнитель взял задачу.
  // Подтверждённые статусы остаются в query cache; событие или перечитывание снимает проекцию.
  const [starting, setStarting] = useState<Set<string>>(() => new Set());
  const pending = useRef(new Set<string>());
  useEffect(() => {
    setStarting((prev) => {
      const next = new Set([...prev].filter((key) => tasks?.some((t) =>
        startKey(t) === key && (t.status === "new" || t.status === "draft"))));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);
  const setStartError = (task: Task, error: unknown) =>
    setStartErrors((all) => {
      const next = { ...all };
      if (error === null) delete next[startKey(task)];
      else next[startKey(task)] = error;
      return next;
    });
  const start = useMutation({
    mutationFn: async (task: Task) => {
      if (task.status === "draft") {
        const ready = await readyTasks(task.project_id, [task.id]);
        client.setQueryData<Task[]>(listKey, (all) => all?.map((t) =>
          startKey(t) === startKey(task) ? (ready.find((r) => r.id === task.id) ?? { ...t, status: "new" }) : t));
      }
      return startTask(task.project_id, task.id);
    },
    onMutate: (task) => {
      setStartError(task, null);
      setStarting((all) => new Set([...all, startKey(task)]));
    },
    onError: (e, task) => {
      setStartError(task, e);
      setStarting((all) => { const next = new Set(all); next.delete(startKey(task)); return next; });
    },
    onSettled: (_, __, task) => { pending.current.delete(startKey(task)); },
    onSuccess: async (r, task) => {
      notifyOk(t("Исполнитель запущен"), t("{runner} возьмёт {id}", { runner: r.runner, id: task.id }));
      await Promise.all([refresh(task), client.invalidateQueries({ queryKey: qk.runners(task.project_id) })]);
    },
  });

  const handlers: BoardHandlers = {
    onStart(task) {
      if (pending.current.has(startKey(task)) || starting.has(startKey(task))) return;
      pending.current.add(startKey(task));
      start.mutate(task);
    },
    isStarting: (task) => starting.has(startKey(task)),
    startError: (task) => startErrors[startKey(task)] ?? null,
    onMove(task, to) {
      const kind = moveKind(task.status, to);
      if (!kind) return;
      if (kind === "start") {
        handlers.onStart(task);
      } else if (kind === "hold") {
        move.reset();
        setHoldFor(task);
      } else {
        move.mutate({ task, to });
      }
    },
    onAction(a) {
      mergeM.reset();
      setAction(a);
    },
  };

  const dialogs = (
    <>
      <PromptDialog
        open={holdFor !== null}
        title={holdFor ? t("На паузу: {id}", { id: holdFor.id }) : t("На паузу")}
        label={t("Причина")}
        required
        multiline
        confirmLabel={t("На паузу")}
        busy={move.isPending}
        error={holdFor ? move.error : null}
        onConfirm={(reason) => holdFor && move.mutate({ task: holdFor, to: "hold", reason })}
        onClose={() => !move.isPending && setHoldFor(null)}
      />
      <ConfirmDialog
        open={action?.kind === "merge"}
        title={t("Влить задачу?")}
        text={action ? t("Ветка задачи {id} будет влита в основную.", { id: action.task.id }) : ""}
        confirmLabel={t("Влить")}
        busy={mergeM.isPending}
        error={mergeM.error}
        onConfirm={() => action && mergeM.mutate(action.task)}
        onClose={() => !mergeM.isPending && setAction(null)}
      />
    </>
  );

  return { handlers, dialogs };
}

// ---------- ряд колонок с перетаскиванием ----------

export function BoardSkeleton() {
  return (
    <div aria-hidden="true" className="flex min-h-0 flex-1 gap-2 overflow-hidden">
      {BOARD_COLUMNS.map((s) => (
        <div key={s} className="flex min-w-0 flex-1 basis-0 flex-col gap-1.5 rounded-lg bg-muted/40 p-1.5">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      ))}
    </div>
  );
}

export function BoardRow({
  columns,
  tasks,
  allTasks,
  pid,
  projectName,
  live,
  handlers,
  bySprint,
  workNote,
  waits,
  epics,
}: {
  /** Большие задачи (`groupEpics`): их карточки — с прогрессом и подзадачами внутри. */
  epics?: Map<string, Epic>;
  /** Строка под заголовком колонки «В работе»: загрузка машины. */
  workNote?: ReactNode;
  /** Почему новые задачи не стартуют, по ключу `проект/ID` (из сервиса). */
  waits?: Map<string, TaskWaiting>;
  columns: TaskStatus[];
  /** Задачи после фильтров. */
  tasks: Task[];
  /** Все задачи — чтобы знать, какие зависимости уже готовы. */
  allTasks: Task[];
  pid?: number;
  projectName?: (pid: number) => string;
  live: Set<string>;
  handlers?: BoardHandlers;
  bySprint: boolean;
}): ReactNode {
  const [drag, setDrag] = useState<Task | null>(null);
  const [picked, setPicked] = useState<TaskStatus | null>(null);
  tasks = tasks.map((t) => handlers?.isStarting?.(t) && (t.status === "new" || t.status === "draft") ? { ...t, status: "work" } : t);
  const activeCol = picked && columns.includes(picked) ? picked : (columns.find((s) => tasks.some((t) => t.status === s)) ?? columns[0] ?? null);
  const targets = drag ? moveTargets(drag.status) : [];
  const finished = new Set(allTasks.filter((t) => t.status === "done" || t.status === "old").map((t) => `${t.project_id}/${t.id}`));
  const dropFor = (s: TaskStatus): DropState => (!drag || s === drag.status ? null : targets.includes(s) ? "ok" : "no");
  return (
    <>
      <div role="tablist" aria-label={t("Колонки доски")} data-board-switcher className="flex shrink-0 gap-1 overflow-x-auto sm:hidden">
        {columns.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={s === activeCol}
            onClick={() => setPicked(s)}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
              s === activeCol ? "border-ring bg-muted font-semibold text-foreground" : "border-border bg-transparent text-muted-foreground",
            )}
          >
            {STATUS_LABEL[s]}
            <span className="tabular-nums">{tasks.filter((t) => t.status === s).length}</span>
          </button>
        ))}
      </div>
    <div data-board-row data-dragging={drag ? "true" : undefined} className="flex min-h-0 flex-1 snap-x snap-proximity scroll-px-2 gap-3 overflow-x-auto pb-1 max-sm:snap-mandatory">
      {columns.map((s) => (
        <BoardColumn
          key={s}
          active={s === activeCol}
          status={s}
          tasks={tasks.filter((t) => t.status === s)}
          pid={pid}
          projectName={projectName}
          live={live}
          finished={finished}
          waits={waits}
          epics={epics}
          handlers={handlers}
          bySprint={bySprint}
          drop={dropFor(s)}
          note={s === "work" ? workNote : undefined}
          onDragStart={setDrag}
          onDragEnd={() => setDrag(null)}
          onDrop={(to) => {
            const t = drag;
            setDrag(null);
            if (t && handlers) handlers.onMove(t, to);
          }}
        />
      ))}
    </div>
    </>
  );
}
