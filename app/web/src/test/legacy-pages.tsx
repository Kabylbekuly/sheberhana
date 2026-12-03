/**
 * Тесты страниц, чьи адреса после SPR-65 (этап 5) перенаправляют: `renderLegacyAt(url)` отрисовывает
 * приложение так же, как `renderAt`, но по старым адресам стоят сами страницы, а не перенаправления.
 * Код страниц пока лежит в репозитории; когда его удалят, удалят и тесты, и этот файл.
 */
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter, useLocation, useRoutes, UNSAFE_RouteContext } from "react-router";
import type { RouteObject } from "react-router";
import { buildPageRoutes } from "../routes.tsx";
import { TaskPanel } from "../pages/task/TaskPanel.tsx";
import { PanelNavigation, panelState } from "../pages/task/panel-navigation.tsx";
import { PAGES } from "../layout/pages.ts";
import type { PageRoute } from "../layout/page-route.ts";
import { newClient } from "./helpers.tsx";
import { ChatPage as RoomPage } from "../pages/chat/ChatPage.tsx";
import { ReportPage } from "../pages/chat/report/ReportPage.tsx";
import { ChatPage as IdeaChatPage } from "../pages/chats/ChatPage.tsx";
import { IdeasPage, IdeasRedirect } from "../pages/ideas/IdeasPage.tsx";
import { IdeaPage } from "../pages/ideas/detail/IdeaPage.tsx";
import { KbGraphPage } from "../pages/kb-graph/KbGraphPage.tsx";
import { ProjectOverviewPage } from "../pages/project-overview/ProjectOverviewPage.tsx";
import { ProjectHistoryRedirect } from "../pages/project-history/ProjectHistoryPage.tsx";
import { TodayPage } from "../pages/today/TodayPage.tsx";
import { DayRedirect } from "../pages/day/DayRedirect.tsx";

/** Старые страницы по их прежним адресам. */
const OLD: Record<string, PageRoute["element"]> = {
  ideas: <IdeasPage />,
  "ideas/:key": <IdeaPage />,
  today: <TodayPage />,
  "today/:date": <TodayPage />,
  "p/:pid/overview": <ProjectOverviewPage />,
  "p/:pid/chat": <RoomPage />,
  "p/:pid/chat/report": <ReportPage />,
  "p/:pid/room/:num": <RoomPage />,
  "p/:pid/kb/graph": <KbGraphPage />,
  "p/:pid/chats/:id": <IdeaChatPage />,
  "p/:pid/history": <ProjectHistoryRedirect />,
  "p/:pid/day": <DayRedirect />,
  "p/:pid/day/:date": <DayRedirect />,
  "p/:pid/plans": <IdeasRedirect />,
  "p/:pid/orchestras": <IdeasRedirect />,
  "p/:pid/chats": <IdeasRedirect />,
};

const legacyPages: PageRoute[] = PAGES.map((p) => (Object.hasOwn(OLD, p.path) ? { ...p, element: OLD[p.path] } : p));
const pageRoutes: RouteObject[] = buildPageRoutes(legacyPages);

/** То же, что `ModalRoutes` в `routes.tsx`: панель задачи поверх фона. */
function ModalRouteContent() {
  const location = useLocation();
  const state = panelState(location.state);
  const background = useRoutes(pageRoutes, state?.background ?? location);
  const panel = useRoutes([{ path: "/p/:pid/tasks/:id", element: <TaskPanel /> }, { path: "*", element: null }], location);
  return <PanelNavigation.Provider value={state}>{background}{state ? panel : null}</PanelNavigation.Provider>;
}

const routes: RouteObject[] = [
  {
    ...pageRoutes[0],
    element: (
      <UNSAFE_RouteContext.Provider value={{ matches: [], outlet: null, isDataRoute: false }}>
        <ModalRouteContent />
      </UNSAFE_RouteContext.Provider>
    ),
  },
];

export function renderLegacyAt(url: string, opts: { client?: QueryClient } = {}) {
  const client = opts.client ?? newClient();
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  const result = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...result, router, client };
}
