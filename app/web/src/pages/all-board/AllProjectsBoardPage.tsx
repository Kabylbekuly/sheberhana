import { useQueries, useQuery } from "@tanstack/react-query";
import type { TaskWaiting } from "@sheberhana/shared";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { getWaiting, listAllTasks, listProjects, qk } from "../../api.ts";
import { LOAD_POLL_MS } from "../board/WorkLoad.tsx";
import { waitMap } from "../board/WaitWhy.tsx";
import { loadLastProject } from "../../layout/project.ts";
import { AutoplayButton, AutoplayMenu } from "../board/AutoplayButton.tsx";
import { BoardScope } from "../board/BoardScope.tsx";
import { BoardRow, BoardSkeleton, BoardToolbar, applyFilters, boardColumns, useBoardActions, useBoardFilters, useBoardPrefs } from "../board/board-kit.tsx";

const noLive = new Set<string>();

/**
 * `/board` — «Доска» в режиме «Все проекты»: задачи всех проектов, колонки, карточки и действия как у доски
 * проекта, на карточке — проект. Переключатель в шапке ведёт на доску последнего открытого проекта.
 */
export function AllProjectsBoardPage() {
  const filters = useBoardFilters();
  const [prefs, setPrefs] = useBoardPrefs();

  const tasksQ = useQuery({ queryKey: qk.allTasks(), queryFn: () => listAllTasks() });
  const { handlers, dialogs } = useBoardActions(qk.allTasks(), tasksQ.data);
  const projectsQ = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  // причины ожидания — только у проектов, где есть новые задачи
  const withNew = [...new Set((tasksQ.data ?? []).filter((task) => task.status === "new").map((task) => task.project_id))].sort((a, b) => a - b);
  const waits = useQueries({
    queries: withNew.map((pid) => ({ queryKey: qk.waiting(pid), queryFn: () => getWaiting(pid), refetchInterval: LOAD_POLL_MS })),
    combine: (rs) => {
      const m = new Map<string, TaskWaiting>();
      rs.forEach((r, i) => waitMap(withNew[i]!, r.data?.tasks, m));
      return m;
    },
  });

  // «Этот проект» — последний открытый проект, если он ещё есть в списке
  const last = loadLastProject();
  const lastPid = last !== null && projectsQ.data?.some((p) => p.id === last && !p.archived) ? last : null;
  const header = <PageHeader actions={<BoardScope scope="all" pid={lastPid} />} />;

  if (tasksQ.isError) {
    return (
      <Page header={header}>
        <ErrorState title={t("Не удалось открыть общую доску")} error={tasksQ.error} onRetry={() => void tasksQ.refetch()} />
      </Page>
    );
  }

  if (!tasksQ.data) {
    return (
      <Page fill header={header}>
        <LoadingState text={t("загружаю доску…")} rows={0} />
        <BoardSkeleton />
      </Page>
    );
  }

  const tasks = tasksQ.data;
  const projects = (projectsQ.data ?? []).filter((p) => !p.archived);
  // В фильтре выбран один проект — кнопка переключает его; иначе — меню по всем проектам.
  const picked = filters.values.project ? projects.find((p) => String(p.id) === filters.values.project) : undefined;
  const autoplay = picked ? (
    <AutoplayButton project={picked} tasks={tasks.filter((task) => task.project_id === picked.id)} />
  ) : (
    <AutoplayMenu projects={projects} tasks={tasks} loading={projectsQ.isPending} error={projectsQ.isError} />
  );

  if (tasks.length === 0) {
    return (
      <Page fill header={header}>
        <EmptyState title={t("Задач пока нет")} description={t("Задачи проектов появятся здесь, когда их создадут на досках проектов.")} />
        <BoardRow columns={boardColumns(prefs)} tasks={tasks} allTasks={tasks} live={noLive} handlers={handlers} bySprint={prefs.bySprint} />
        {autoplay}
      </Page>
    );
  }

  const names = new Map((projectsQ.data ?? []).map((p) => [p.id, p.name]));
  const nameOf = (pid: number) => names.get(pid) ?? t("Проект {pid}", { pid });
  const projectIds = [...new Set(tasks.map((task) => task.project_id))].sort((a, b) => a - b);
  const columns = boardColumns(prefs);
  const shown = applyFilters(tasks, filters.values);

  return (
    <Page fill header={header} className="gap-3">
      <BoardToolbar
        tasks={tasks}
        shownCount={shown.filter((task) => columns.includes(task.status)).length}
        draftCount={shown.filter((task) => task.status === "draft").length}
        filters={filters}
        prefs={prefs}
        setPrefs={setPrefs}
        projects={projectIds.map((id) => ({ value: String(id), label: nameOf(id) }))}
      />
      <BoardRow columns={columns} tasks={shown} allTasks={tasks} projectName={nameOf} live={noLive} handlers={handlers} bySprint={prefs.bySprint} waits={waits} />
      {dialogs}
      {autoplay}
    </Page>
  );
}
