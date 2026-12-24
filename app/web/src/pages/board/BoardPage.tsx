import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, useHotkey } from "@/components/app";
import { t } from "@/i18n";
import { getProject, getWaiting, listRunners, listTasks, qk } from "../../api.ts";
import { AutoplayButton } from "./AutoplayButton.tsx";
import { BoardScope } from "./BoardScope.tsx";
import { LOAD_POLL_MS } from "./WorkLoad.tsx";
import { waitMap } from "./WaitWhy.tsx";
import { groupEpics } from "./epic.tsx";
import { BoardRow, BoardSkeleton, BoardToolbar, applyFilters, boardColumns, useBoardActions, useBoardFilters, useBoardPrefs } from "./board-kit.tsx";

// ---------- страница ----------

export function BoardPage() {
  const params = useParams();
  const pid = /^\d+$/.test(params.pid ?? "") ? Number(params.pid) : NaN;
  const valid = Number.isFinite(pid);
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const filters = useBoardFilters();
  const [prefs, setPrefs] = useBoardPrefs();

  const tasksQ = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid), enabled: valid });
  const { handlers, dialogs } = useBoardActions(qk.tasks(pid), tasksQ.data);
  const runnersQ = useQuery({ queryKey: qk.runners(pid), queryFn: () => listRunners(pid), enabled: valid });
  const projectQ = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid), enabled: valid });
  const waitingQ = useQuery({ queryKey: qk.waiting(pid), queryFn: () => getWaiting(pid), enabled: valid, refetchInterval: LOAD_POLL_MS });
  // задачи поменялись (событие, действие) — причины ожидания перечитать, не дожидаясь опроса
  const client = useQueryClient();
  const tasksAt = useRef(0);
  useEffect(() => {
    const at = tasksQ.dataUpdatedAt;
    if (tasksAt.current !== 0 && at !== tasksAt.current) void client.invalidateQueries({ queryKey: qk.waiting(pid) });
    tasksAt.current = at;
  }, [client, pid, tasksQ.dataUpdatedAt]);
  const waits = useMemo(() => waitMap(pid, waitingQ.data?.tasks), [pid, waitingQ.data]);

  useHotkey("c", () => navigate(`/p/${pid}/tasks/new`), { enabled: valid, label: t("Новая задача") });
  useHotkey("/", () => searchRef.current?.focus(), { enabled: valid, label: t("Найти задачу") });

  if (!valid || tasksQ.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState
          title={t("Не удалось открыть доску")}
          error={valid ? tasksQ.error : t("Неверный номер проекта")}
          onRetry={valid ? () => void tasksQ.refetch() : undefined}
        />
        <Button asChild variant="outline" size="sm" className="self-start">
          <Link to="/projects" className="text-foreground! no-underline">
            {t("К проектам")}
          </Link>
        </Button>
      </Page>
    );
  }

  const scope = <BoardScope scope="project" pid={pid} />;
  const header = (actions: ReactNode = scope) => <PageHeader actions={actions} />;

  if (!tasksQ.data) {
    return (
      <Page fill header={header()}>
        <LoadingState text={t("загружаю доску…")} rows={0} />
        <BoardSkeleton />
      </Page>
    );
  }

  const tasks = tasksQ.data;
  const runners = runnersQ.data ?? [];
  const live = new Set(runners.filter((r) => r.alive).map((r) => r.name));
  const hasNew = tasks.some((task) => task.status === "new");
  const nobody = runnersQ.isSuccess && live.size === 0;

  const newTask = (
    <Button asChild size="sm">
      <Link to={`/p/${pid}/tasks/new`} className="text-signal-foreground! no-underline">
        {t("Новая задача")}
        <Kbd aria-hidden="true" className="bg-primary-foreground text-primary border-signal-foreground/20 bg-signal-foreground/10! text-signal-foreground!">
          C
        </Kbd>
      </Link>
    </Button>
  );

  const actions = (
    <>
      {scope}
      {hasNew && nobody ? (
        <Button asChild variant="outline" size="sm">
          <Link to={`/p/${pid}/agents`} className="text-foreground! no-underline">
            {t("Запустить исполнителей")}
          </Link>
        </Button>
      ) : null}
      {newTask}
    </>
  );

  const autoplay = <AutoplayButton project={projectQ.data} tasks={tasks} loading={projectQ.isPending} error={projectQ.isError} />;

  if (tasks.length === 0) {
    return (
      <Page fill header={header(actions)}>
        <EmptyState
          title={t("Задач пока нет")}
          description={t("Создайте задачу вручную или составьте план — lead разобьёт идею на задачи.")}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {newTask}
              <Button asChild variant="outline" size="sm">
                <Link to={`/p/${pid}/tasks/quick`} className="text-foreground! no-underline">
                  {t("Составить план")}
                </Link>
              </Button>
            </div>
          }
        />
        <BoardRow columns={boardColumns(prefs)} tasks={tasks} allTasks={tasks} pid={pid} live={live} handlers={handlers} bySprint={prefs.bySprint} />
        {autoplay}
      </Page>
    );
  }

  const columns = boardColumns(prefs);
  const filtered = applyFilters(tasks, filters.values);
  // большие задачи — одной карточкой с подзадачами внутри; «Плоско» — прежний вид
  const grouped = prefs.flat ? null : groupEpics(tasks, filtered);
  const shown = grouped ? grouped.cards : filtered;
  const shownCount = shown.filter((task) => columns.includes(task.status)).length;
  const draftCount = shown.filter((task) => task.status === "draft").length;

  return (
    <Page fill header={header(actions)} className="gap-3">
      <BoardToolbar
        tasks={tasks}
        shownCount={shownCount}
        draftCount={draftCount}
        filters={filters}
        prefs={prefs}
        setPrefs={setPrefs}
        searchRef={searchRef}
        flatToggle
      />
      <BoardRow
        columns={columns}
        tasks={shown}
        allTasks={tasks}
        pid={pid}
        live={live}
        handlers={handlers}
        bySprint={prefs.bySprint}
        waits={waits}
        epics={grouped?.epics}
      />
      {dialogs}
      {autoplay}
    </Page>
  );
}
