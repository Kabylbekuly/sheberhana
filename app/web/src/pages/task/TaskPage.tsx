import { useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { ExternalLinkIcon, PauseCircleIcon, PencilIcon, TriangleAlertIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { isHumanTask } from "@sheberhana/shared";
import type { Task, TaskDetail } from "@sheberhana/shared";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  PersonBadge,
  StatusBadge,
  incompleteInfo,
} from "@/components/app";
import { useIsMobile } from "@/hooks/use-mobile";
import { ApiError, getTask, listProjects, listTasks, qk } from "../../api.ts";
import { PreviewPanel } from "./PreviewPanel.tsx";
import { money } from "../../format.ts";
import { TaskDescription } from "./TaskDescription.tsx";
import { TaskLinks } from "./links/TaskLinks.tsx";
import { TaskDecisions } from "./TaskDecisions.tsx";
import { DiffPanel } from "./diff/DiffPanel.tsx";
import { RunsPanel } from "./runs/RunsPanel.tsx";
import { Journal } from "./Journal.tsx";
import { Subtasks } from "./Subtasks.tsx";
import { TaskRating } from "./TaskRating.tsx";
import { useTaskActions } from "./TaskActions.tsx";
import { Copyable, TaskFields } from "./TaskFields.tsx";
import { PrLine } from "../board/pr.tsx";
import { TaskReply } from "./TaskReply.tsx";
import { PanelNavigation } from "./panel-navigation.tsx";
import { LocalGraph } from "../kb-graph/LocalGraph.tsx";

const TABS = ["description", "runs", "diff", "preview", "journal"] as const;
type Tab = (typeof TABS)[number];

/** Старый styles.css красит все `<a>` акцентом и стоит вне слоёв — у ссылок-кнопок перебиваем `!`. */
const LINK_BTN = "text-foreground! no-underline";

const enc = encodeURIComponent;

const isTab =(v: string | null): v is Tab => TABS.includes(v as Tab);

/** Страница задачи: загрузка, «не найдена», ошибка — и сама задача (`TaskView`). */
export function TaskPage() {
  return <TaskContent />;
}

/** Общие загрузка, вкладки, действия и блоки полной страницы и боковой панели. */
export function TaskContent({ panel = false }: { panel?: boolean }) {
  const location = useLocation();
  const params = useParams();
  const pid = Number(params.pid);
  const id = params.id ?? "";
  const [search, setSearch] = useSearchParams();
  const tabParam = search.get("tab");
  const tab: Tab = isTab(tabParam) ? tabParam : "description";

  const task = useQuery({ queryKey: qk.task(pid, id), queryFn: () => getTask(pid, id) });
  const parentId = task.data?.parent_id;
  const hasDeps = (task.data?.depends_on.length ?? 0) > 0 || !!parentId;
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid), enabled: hasDeps });
  const parent = parentId ? tasks.data?.find((x) => x.id === parentId) : undefined;

  const board = `/p/${pid}`;
  // вкладка «Предпросмотр» есть, только если у проекта задан preview
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const hasPreview = !!projects.data?.find((p) => p.id === pid)?.preview;

  function selectTab(value: string) {
    setSearch(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", value);
        return next;
      },
      { replace: true, state: location.state },
    );
  }

  if (task.isError && !task.data) {
    const missing = task.error instanceof ApiError && task.error.status === 404;
    return (
      <Page header={<PageHeader />}>
        {missing ? (
          <EmptyState
            title={`Задача ${id} не найдена.`}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={board}>К доске</Link>
              </Button>
            }
          />
        ) : (
          <ErrorState error={task.error} title="Не удалось загрузить задачу:" onRetry={() => void task.refetch()} />
        )}
      </Page>
    );
  }
  if (!task.data) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState />
      </Page>
    );
  }

  return (
    <TaskView
      panel={panel}
      pid={pid}
      task={task.data}
      tasks={tasks.data}
      parentTitle={parent?.title}
      tab={tab === "preview" && !hasPreview ? "description" : tab}
      selectTab={selectTab}
      hasPreview={hasPreview}
    />
  );
}

interface TaskViewProps {
  panel?: boolean;
  pid: number;
  task: TaskDetail;
  /** Задачи проекта (статусы зависимостей); пока не загружены — `undefined`. */
  tasks: Task[] | undefined;
  parentTitle: string | undefined;
  tab: Tab;
  selectTab: (value: string) => void;
  /** У проекта задан preview — показываем вкладку «Предпросмотр». */
  hasPreview?: boolean;
}

/**
 * Загруженная задача. Сверху вниз: шапка с названием и главным действием, сводка (статус, ID, исполнитель, цена),
 * затем описание с вкладками и оценка; свойства — справа, на телефоне — свёрнутым блоком под сводкой.
 */
function TaskView({ pid, task: t, tasks, parentTitle, tab, selectTab, panel = false, hasPreview = false }: TaskViewProps) {
  const mobile = useIsMobile();
  // панель открыта кнопкой «Ответить» — поле ответа сразу развёрнуто
  const replyOpen = useContext(PanelNavigation)?.reply === true;

  /** «Вернуть с замечанием»: замечания к строкам и отправка — в блоке приёмки на вкладке «Изменения». */
  function openReview() {
    selectTab("diff");
    setTimeout(() => {
      const box = document.querySelector<HTMLElement>("[data-review]");
      box?.scrollIntoView?.({ block: "center" });
      box?.querySelector("textarea")?.focus();
    }, 0);
  }

  const actions = useTaskActions({ pid, task: t, onReturn: openReview });
  const fields = <TaskFields pid={pid} task={t} tasks={tasks} />;
  // плашка о незаполненной карточке — пока задача ждёт исполнителя
  const waits = t.status === "draft" || t.status === "new" || t.status === "hold";
  const incomplete = waits ? incompleteInfo(t.scope, t.incomplete) : null;

  const header = (
    <PageHeader
      // название задачи длинное: на этой странице оно чуть крупнее и переносится на вторую строку, а не обрезается
      className="[&_h1]:line-clamp-2 [&_h1]:text-base [&_h1]:whitespace-normal"
      // заголовок и вкладка браузера — название задачи; ID виден в сводке ниже
      object={t.title}
      actions={
        <>
          {actions.main}
          {/* у черновика правка — само главное действие; без главного действия «Изменить» заметнее */}
          {t.status === "draft" ? null : (
            <Button asChild variant={actions.main ? "ghost" : "outline"} size="sm" className={LINK_BTN}>
              <Link to={`/p/${pid}/tasks/${enc(t.id)}/edit`}>
                <PencilIcon aria-hidden="true" />
                Изменить
              </Link>
            </Button>
          )}
          <Button asChild variant="ghost" size="sm" className={LINK_BTN}>
            <a href={`/api/projects/${pid}/tasks/${enc(t.id)}/file`} target="_blank" rel="noreferrer">
              <ExternalLinkIcon aria-hidden="true" />
              Файл задачи
            </a>
          </Button>
        </>
      }
    />
  );

  return (
    <Page header={panel ? (
      <header className="flex flex-col gap-3 border-b p-4 pr-10">
        <h2 className="m-0 text-base font-semibold">{t.title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={t.status} />
          <Copyable value={t.id} what="ID" />
          <Button asChild variant="outline" size="sm"><Link replace to={`/p/${pid}/tasks/${enc(t.id)}`}>Открыть на всю страницу</Link></Button>
          <Button asChild variant="ghost" size="sm"><Link to={`/p/${pid}/tasks/${enc(t.id)}/edit`}>Изменить</Link></Button>
          {actions.main}
        </div>
      </header>
    ) : header}>
      <section aria-label="Сводка" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge status={t.status} />
          <Copyable value={t.id} what="ID" />
          {t.owner ? <PersonBadge name={t.owner} /> : <span className="text-xs text-muted-foreground">без исполнителя</span>}
          <span className="text-xs whitespace-nowrap text-muted-foreground" title="Цена задачи">
            {money(t.cost)}
          </span>
          {/* задача для человека не вливается: merged = "-" — служебная отметка закрытия (SPR-46-SERVER-HUMAN_TASKS) */}
          {t.merged && !isHumanTask(t) ? (
            <span className="text-xs text-muted-foreground">
              влита: <code className="font-mono text-foreground">{t.merged}</code>
            </span>
          ) : null}
          <PrLine task={t} />
        </div>
        {actions.more}
      </section>
      {actions.feedback}
      {actions.dialogs}
      {mobile || panel ? (
        <details data-part="fields">
          <summary className="cursor-pointer text-ui font-medium">Свойства</summary>
          <div className="pt-2">{fields}</div>
        </details>
      ) : null}
      <div className={panel ? "grid items-start gap-6" : "grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]"}>
        <div className="flex min-w-0 flex-col gap-4">
          {t.parent_id ? (
            <p className="m-0 min-w-0 truncate text-ui text-muted-foreground">
              Часть задачи{" "}
              <Link to={`/p/${pid}/tasks/${enc(t.parent_id)}`} className="font-mono text-xs">
                {t.parent_id}
              </Link>
              {parentTitle ? `: ${parentTitle}` : ""}
            </p>
          ) : null}
          {t.hold_reason ? (
            <Alert role="note" className="border-warning/60 bg-warning/10 text-foreground">
              <PauseCircleIcon aria-hidden="true" className="text-warning!" />
              <AlertTitle>Причина паузы:</AlertTitle>
              <AlertDescription className="text-foreground">{t.hold_reason}</AlertDescription>
            </Alert>
          ) : null}
          {t.status === "hold" ? <TaskReply pid={pid} task={t} initialOpen={replyOpen} /> : null}
          {incomplete ? (
            <Alert role="note" data-part="incomplete" className="border-warning/60 bg-warning/10 text-foreground">
              <TriangleAlertIcon aria-hidden="true" className="text-warning!" />
              <AlertTitle>{incomplete.blocking ? "Исполнитель не возьмёт:" : "Карточка не заполнена:"}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                <span>
                  {incomplete.reason}
                  {incomplete.blocking ? null : (
                    <span className="text-muted-foreground"> — исполнитель возьмёт, но может понять задачу не так</span>
                  )}
                </span>
                <Button asChild variant="outline" size="sm" className={LINK_BTN}>
                  <Link to={`/p/${pid}/tasks/${enc(t.id)}/edit`}>
                    <PencilIcon aria-hidden="true" />
                    Заполнить
                  </Link>
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {t.parent_id ? null : <Subtasks pid={pid} task={t} />}
          <Tabs value={tab} onValueChange={selectTab} className="gap-3">
            <TabsList aria-label="Разделы задачи">
              <TabsTrigger value="description">Описание</TabsTrigger>
              <TabsTrigger value="runs">Запуски</TabsTrigger>
              <TabsTrigger value="diff">Изменения</TabsTrigger>
              {hasPreview ? <TabsTrigger value="preview">Предпросмотр</TabsTrigger> : null}
              <TabsTrigger value="journal">
                Журнал
                <span className="rounded-sm bg-muted-foreground/15 px-1 font-mono text-xs text-muted-foreground">
                  {t.events.length}
                </span>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="description">
              <TaskDescription pid={pid} task={t} />
              <TaskLinks pid={pid} taskId={t.id} />
              {/* свёрнут: граф проекта запрашивается, только когда блок раскроют */}
              <LocalGraph key={t.id} pid={pid} center={`task:${t.id}`} className="mt-4" />
              <TaskDecisions pid={pid} scope={t.scope} />
            </TabsContent>
            <TabsContent value="runs">
              <RunsPanel pid={pid} taskId={t.id} />
            </TabsContent>
            <TabsContent value="diff">
              <DiffPanel pid={pid} taskId={t.id} task={t} />
            </TabsContent>
            {hasPreview ? (
              <TabsContent value="preview">
                <PreviewPanel pid={pid} taskId={t.id} />
              </TabsContent>
            ) : null}
            <TabsContent value="journal">
              <Journal pid={pid} taskId={t.id} events={t.events} />
            </TabsContent>
          </Tabs>
          {t.merged && !isHumanTask(t) ? <TaskRating pid={pid} task={t} /> : null}
        </div>
        {mobile || panel ? null : <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-0">{fields}</aside>}
      </div>
    </Page>
  );
}
