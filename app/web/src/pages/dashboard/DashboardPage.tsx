import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { getDashboard, getHome, qk } from "../../api.ts";
import { ANCHOR } from "./overview/DashboardOverview.tsx";
import { AttentionList } from "./attention/AttentionList.tsx";
import { AutopilotDecisions } from "./autopilot/AutopilotDecisions.tsx";
import { AutopilotToggle } from "./autopilot/AutopilotToggle.tsx";
import { MyWaitingList } from "./my/MyWaitingList.tsx";
import { isPerson, useViewer } from "../../auth/viewer.ts";
import { t } from "@/i18n";

/** Одна строка «кто работает»: исполнители и их задачи. */
function WorkingLine({ project }: { project?: number }) {
  const home = useQuery({ queryKey: qk.home(project), queryFn: () => getHome(project) });
  const cls = "m-0 min-w-0 break-words text-sm text-muted-foreground";
  if (home.isError) {
    return (
      <p data-testid="working-line" className={cls}>
        {t("Не удалось узнать, кто работает")}
      </p>
    );
  }
  if (!home.data) {
    return (
      <p data-testid="working-line" className={cls}>
        {t("Загружаю, кто работает…")}
      </p>
    );
  }
  const live = home.data.live;
  const text =
    live.length === 0
      ? t("Сейчас никто не работает")
      : t("Сейчас работают: {list}", { list: live.map((l) => (l.task_id ? `${l.label} — ${l.task_id}` : l.label)).join(", ") });
  return (
    <p id={ANCHOR.agents} data-testid="working-line" className={`${cls} scroll-mt-4`}>
      {text}
    </p>
  );
}

/**
 * `/` — «Ждёт меня». Владельцу — что решить: «Решить», «Принять», «Сбои» — и строка «кто работает»; обзор дня,
 * оценки, проекты, график и расход — на «Сегодня». Человеку со своим входом — его личный список
 * (SPR-46-WEB-LOGIN). Пока не известно, кто открыл сайт, — панель владельца, как раньше, но её ошибку
 * (человеку сервис панель не отдаёт) не показываем до ответа «кто я».
 */
export function DashboardPage() {
  const viewer = useViewer();
  if (isPerson(viewer)) {
    return (
      <Page header={<PageHeader title={t("Ждёт меня")} />} className="overflow-x-hidden max-sm:px-3">
        <MyWaitingList />
      </Page>
    );
  }
  return <OwnerDashboard viewerPending={viewer.kind === "pending"} />;
}

function OwnerDashboard({ viewerPending }: { viewerPending: boolean }) {
  const dashboard = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const [params] = useSearchParams();
  const raw = params.get("project");
  const project = raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined;
  const projects = dashboard.data?.projects ?? [];

  let body;
  if (dashboard.isError && viewerPending) {
    body = <LoadingState text={t("загружаю панель…")} />;
  } else if (dashboard.isError) {
    body = (
      <ErrorState error={dashboard.error} title={t("Не удалось загрузить панель")} onRetry={() => void dashboard.refetch()} />
    );
  } else if (!dashboard.data) {
    body = <LoadingState text={t("загружаю панель…")} />;
  } else if (projects.length === 0) {
    body = (
      <EmptyState
        title={t("Подключите первый проект")}
        description={t("Подключите папку с git-репозиторием — здесь появятся проекты, агенты и решения.")}
        action={
          <Button asChild>
            <Link to="/projects/new" className="text-primary-foreground! no-underline">
              {t("Подключить проект")}
            </Link>
          </Button>
        }
      />
    );
  } else {
    body = (
      <div className="flex w-full min-w-0 flex-col gap-4">
        <div id={ANCHOR.waiting} className="w-full min-w-0 scroll-mt-4">
          <AttentionList
            empty={
              <p data-testid="nothing-waits" className="m-0 text-sm text-muted-foreground">
                {t("Всё решено")}
              </p>
            }
          />
        </div>
        <WorkingLine project={project} />
        <AutopilotDecisions project={project} projects={projects} />
      </div>
    );
  }

  const actions = (
    <>
      {projects.length > 0 ? <AutopilotToggle project={project} projects={projects} /> : null}
      <Button asChild variant="outline" size="sm">
        <Link to="/board" className="text-foreground! no-underline">
          {t("Общая доска")}
        </Link>
      </Button>
    </>
  );

  return (
    <Page header={<PageHeader title={t("Ждёт меня")} actions={actions} />} className="overflow-x-hidden max-sm:px-3">
      {body}
    </Page>
  );
}
