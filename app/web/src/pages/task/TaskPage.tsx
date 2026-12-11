import { useContext, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useParams, useSearchParams } from "react-router";
import { ExternalLinkIcon, PanelRightOpenIcon, PauseCircleIcon, PencilIcon, TriangleAlertIcon } from "lucide-react";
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
import { t, tNodes } from "@/i18n";
import { ApiError, getTask, listProjects, listTasks, qk } from "../../api.ts";
import { PreviewPanel } from "./PreviewPanel.tsx";
import { money } from "../../format.ts";
import { TaskDescription } from "./TaskDescription.tsx";
import { TaskLinks } from "./links/TaskLinks.tsx";
import { TaskDecisions } from "./TaskDecisions.tsx";
import { RunsPanel } from "./runs/RunsPanel.tsx";
import { Journal } from "./Journal.tsx";
import { DocResult } from "./DocResult.tsx";
import { Subtasks } from "./Subtasks.tsx";
import { TaskRating } from "./TaskRating.tsx";
import { useTaskActions } from "./TaskActions.tsx";
import { Copyable, TaskFields } from "./TaskFields.tsx";
import { PrLine } from "../board/pr.tsx";
import { TaskReply } from "./TaskReply.tsx";
import { SidePanel, defaultSideTab, isSideTab, type SideTab } from "./side/SidePanel.tsx";
import { useSideHidden, useWide } from "./side/prefs.ts";
import { PanelNavigation } from "./panel-navigation.tsx";
import { LocalGraph } from "../kb-graph/LocalGraph.tsx";

const TABS = ["description", "runs", "preview", "journal"] as const;
type Tab = (typeof TABS)[number];
/** Прежние вкладки страницы, переехавшие в правую панель: старые ссылки `?tab=diff` открывают её вкладку. */
const MOVED: Record<string, SideTab> = { diff: "changes", terminal: "terminal" };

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
  const sideParam = search.get("side");
  const movedSide = tabParam ? MOVED[tabParam] : undefined;

  const task = useQuery({ queryKey: qk.task(pid, id), queryFn: () => getTask(pid, id) });
  const parentId = task.data?.parent_id;
  const hasDeps = (task.data?.depends_on.length ?? 0) > 0 || !!parentId;
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid), enabled: hasDeps });
  const parent = parentId ? tasks.data?.find((x) => x.id === parentId) : undefined;

  const board = `/p/${pid}`;
  // вкладка «Предпросмотр» есть, только если у проекта задан preview
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const hasPreview = !!projects.data?.find((p) => p.id === pid)?.preview;

  function setParam(key: string, value: string) {
    setSearch(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set(key, value);
        if (key === "side" && MOVED[next.get("tab") ?? ""]) next.delete("tab");
        return next;
      },
      { replace: true, state: location.state },
    );
  }
  const selectTab = (value: string) => setParam("tab", value);
  const selectSide = (value: SideTab) => setParam("side", value);

  if (task.isError && !task.data) {
    const missing = task.error instanceof ApiError && task.error.status === 404;
    return (
      <Page header={<PageHeader />}>
        {missing ? (
          <EmptyState
            title={t("Задача {id} не найдена.", { id })}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={board}>{t("К доске")}</Link>
              </Button>
            }
          />
        ) : (
          <ErrorState error={task.error} title={t("Не удалось загрузить задачу:")} onRetry={() => void task.refetch()} />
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
      side={isSideTab(sideParam) ? sideParam : (movedSide ?? defaultSideTab(task.data))}
      selectSide={selectSide}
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
  /** Вкладка правой панели: «Изменения», «Проверки», «Терминал», «Файлы». */
  side: SideTab;
  selectSide: (value: SideTab) => void;
  /** У проекта задан preview — показываем вкладку «Предпросмотр». */
  hasPreview?: boolean;
}

/**
 * Загруженная задача. Сверху вниз: шапка с названием и главным действием, сводка (статус, ID, исполнитель, цена),
 * затем описание с вкладками и оценка; свойства — справа, на телефоне — свёрнутым блоком под сводкой.
 */
function TaskView({ pid, task, tasks, parentTitle, tab, selectTab, side, selectSide, panel = false, hasPreview = false }: TaskViewProps) {
  const mobile = useIsMobile();
  const wide = useWide();
  // панель открыта кнопкой «Ответить» — поле ответа сразу развёрнуто
  const replyOpen = useContext(PanelNavigation)?.reply === true;
  // правая панель (кнопки решения, изменения, проверки, терминал, файлы) — у задач агентов
  const [sideHidden, setSideHidden] = useSideHidden();
  const hasSide = !isHumanTask(task);
  const sideShown = hasSide && !sideHidden;
  // справа — на полной странице в широком окне; в боковой карточке и на узком экране — под содержимым
  const docked = sideShown && !panel && wide;
  const [returnRequest, setReturnRequest] = useState(0);

  /** «Вернуть с замечанием» из шапки: открыть панель и поле замечания в её кнопках решения. */
  function openReview() {
    setSideHidden(false);
    selectSide("changes");
    setReturnRequest((n) => n + 1);
  }

  // кнопки решения готовой задачи стоят в панели — в шапке их не дублируем
  const actions = useTaskActions({ pid, task, onReturn: openReview, decisionsInPanel: sideShown });
  const fields = <TaskFields pid={pid} task={task} tasks={tasks} />;
  // плашка о незаполненной карточке — пока задача ждёт исполнителя
  const waits = task.status === "draft" || task.status === "new" || task.status === "hold";
  const incomplete = waits ? incompleteInfo(task.scope, task.incomplete) : null;

  const showSideBtn =
    hasSide && sideHidden ? (
      <Button variant="outline" size="sm" data-part="show-side" onClick={() => setSideHidden(false)}>
        <PanelRightOpenIcon aria-hidden="true" />
        {t("Панель задачи")}
      </Button>
    ) : null;
  const sidePanel = sideShown ? (
    <SidePanel
      pid={pid}
      task={task}
      tab={side}
      onTab={selectSide}
      onHide={() => setSideHidden(true)}
      docked={docked}
      returnRequest={returnRequest}
    />
  ) : null;

  const header = (
    <PageHeader
      // название задачи длинное: на этой странице оно чуть крупнее и переносится на вторую строку, а не обрезается
      className="[&_h1]:line-clamp-2 [&_h1]:text-base [&_h1]:whitespace-normal"
      // заголовок и вкладка браузера — название задачи; ID виден в сводке ниже
      object={task.title}
      actions={
        <>
          {actions.main}
          {/* у черновика правка — само главное действие; без главного действия «Изменить» заметнее */}
          {task.status === "draft" ? null : (
            <Button asChild variant={actions.main ? "ghost" : "outline"} size="sm" className={LINK_BTN}>
              <Link to={`/p/${pid}/tasks/${enc(task.id)}/edit`}>
                <PencilIcon aria-hidden="true" />
                {t("Изменить")}
              </Link>
            </Button>
          )}
          <Button asChild variant="ghost" size="sm" className={LINK_BTN}>
            <a href={`/api/projects/${pid}/tasks/${enc(task.id)}/file`} target="_blank" rel="noreferrer">
              <ExternalLinkIcon aria-hidden="true" />
              {t("Файл задачи")}
            </a>
          </Button>
          {showSideBtn}
        </>
      }
    />
  );

  const main = (
    <>
      <section aria-label={t("Сводка")} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge status={task.status} />
          <Copyable value={task.id} what="ID" />
          {task.owner ? <PersonBadge name={task.owner} /> : <span className="text-xs text-muted-foreground">{t("без исполнителя")}</span>}
          <span className="text-xs whitespace-nowrap text-muted-foreground" title={t("Цена задачи")}>
            {money(task.cost)}
          </span>
          {/* задача для человека не вливается: merged = "-" — служебная отметка закрытия (SPR-46-SERVER-HUMAN_TASKS) */}
          {task.merged && !isHumanTask(task) ? (
            <span className="text-xs text-muted-foreground">
              {tNodes("влита: {sha}", { sha: <code key="sha" className="font-mono text-foreground">{task.merged}</code> })}
            </span>
          ) : null}
          <PrLine task={task} />
        </div>
        {actions.more}
      </section>
      {actions.feedback}
      {actions.dialogs}
      {mobile || panel || docked ? (
        <details data-part="fields">
          <summary className="cursor-pointer text-ui font-medium">{t("Свойства")}</summary>
          <div className="pt-2">{fields}</div>
        </details>
      ) : null}
      <div className={panel || docked ? "grid items-start gap-6" : "grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]"}>
        <div className="flex min-w-0 flex-col gap-4">
          {task.parent_id ? (
            <p className="m-0 min-w-0 truncate text-ui text-muted-foreground">
              {tNodes("Часть задачи {link}", {
                link: (
                  <Link key="link" to={`/p/${pid}/tasks/${enc(task.parent_id)}`} className="font-mono text-xs">
                    {task.parent_id}
                  </Link>
                ),
              })}
              {parentTitle ? `: ${parentTitle}` : ""}
            </p>
          ) : null}
          {task.hold_reason ? (
            <Alert role="note" className="border-warning/60 bg-warning/10 text-foreground">
              <PauseCircleIcon aria-hidden="true" className="text-warning!" />
              <AlertTitle>{t("Причина паузы:")}</AlertTitle>
              <AlertDescription className="text-foreground">
                {task.hold_reason}
                {/в настройке репозитория появилось/.test(task.hold_reason) ? (
                  <Link to={`/projects/${pid}/edit?section=repo`}>{t("Открыть «Сторож git» в настройках проекта")}</Link>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}
          {task.status === "hold" ? <TaskReply pid={pid} task={task} initialOpen={replyOpen} /> : null}
          {incomplete ? (
            <Alert role="note" data-part="incomplete" className="border-warning/60 bg-warning/10 text-foreground">
              <TriangleAlertIcon aria-hidden="true" className="text-warning!" />
              <AlertTitle>{incomplete.blocking ? t("Исполнитель не возьмёт:") : t("Карточка не заполнена:")}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                <span>
                  {incomplete.reason}
                  {incomplete.blocking ? null : (
                    <span className="text-muted-foreground"> — {t("исполнитель возьмёт, но может понять задачу не так")}</span>
                  )}
                </span>
                <Button asChild variant="outline" size="sm" className={LINK_BTN}>
                  <Link to={`/p/${pid}/tasks/${enc(task.id)}/edit`}>
                    <PencilIcon aria-hidden="true" />
                    {t("Заполнить")}
                  </Link>
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <DocResult pid={pid} task={task} />
          {task.parent_id ? null : <Subtasks pid={pid} task={task} />}
          <Tabs value={tab} onValueChange={selectTab} className="gap-3">
            <TabsList aria-label={t("Разделы задачи")}>
              <TabsTrigger value="description">{t("Описание")}</TabsTrigger>
              <TabsTrigger value="runs">{t("Запуски")}</TabsTrigger>
              {hasPreview ? <TabsTrigger value="preview">{t("Предпросмотр")}</TabsTrigger> : null}
              <TabsTrigger value="journal">
                {t("Журнал")}
                <span className="rounded-sm bg-muted-foreground/15 px-1 font-mono text-xs text-muted-foreground">
                  {task.events.length}
                </span>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="description">
              <TaskDescription pid={pid} task={task} />
              <TaskLinks pid={pid} taskId={task.id} />
              {/* свёрнут: граф проекта запрашивается, только когда блок раскроют */}
              <LocalGraph key={task.id} pid={pid} center={`task:${task.id}`} className="mt-4" />
              <TaskDecisions pid={pid} scope={task.scope} />
            </TabsContent>
            <TabsContent value="runs">
              <RunsPanel pid={pid} taskId={task.id} />
            </TabsContent>
            {hasPreview ? (
              <TabsContent value="preview">
                <PreviewPanel pid={pid} taskId={task.id} />
              </TabsContent>
            ) : null}
            <TabsContent value="journal">
              <Journal pid={pid} taskId={task.id} events={task.events} />
            </TabsContent>
          </Tabs>
          {task.merged && !isHumanTask(task) ? <TaskRating pid={pid} task={task} /> : null}
        </div>
        {mobile || panel || docked ? null : <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-0">{fields}</aside>}
      </div>
    </>
  );

  return (
    <Page fill={docked} className={docked ? "flex-row gap-0 p-0 md:px-0 md:py-0" : undefined} header={panel ? (
      <header className="flex flex-col gap-3 border-b p-4 pr-10">
        <h2 className="m-0 text-base font-semibold">{task.title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={task.status} />
          <Copyable value={task.id} what="ID" />
          <Button asChild variant="outline" size="sm"><Link replace to={`/p/${pid}/tasks/${enc(task.id)}`}>{t("Открыть на всю страницу")}</Link></Button>
          <Button asChild variant="ghost" size="sm"><Link to={`/p/${pid}/tasks/${enc(task.id)}/edit`}>{t("Изменить")}</Link></Button>
          {actions.main}
          {showSideBtn}
        </div>
      </header>
    ) : header}>
      {docked ? (
        <>
          <div data-part="task-main" className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-auto p-4 md:px-6 md:py-5 [&>*]:shrink-0">
            {main}
          </div>
          {sidePanel}
        </>
      ) : (
        <>
          {main}
          {sidePanel}
        </>
      )}
    </Page>
  );
}
