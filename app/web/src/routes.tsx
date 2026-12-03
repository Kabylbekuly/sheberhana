/**
 * Маршруты сайта. Страницы описывают себя сами в `pages/<имя>/route.tsx` — этот файл для новой страницы
 * не правят. Перенаправления старых адресов — в `pages/routes-legacy.tsx`.
 */
import { Link, useLocation, useRoutes, UNSAFE_RouteContext } from "react-router";
import type { RouteObject } from "react-router";
import { TaskPanel } from "./pages/task/TaskPanel.tsx";
import { PanelNavigation, panelState } from "./pages/task/panel-navigation.tsx";
import { Button } from "@/components/ui/button";
import { EmptyState, Page, PageHeader } from "@/components/app";
import { Layout } from "./layout/Layout.tsx";
import { PAGES } from "./layout/pages.ts";
import type { PageRoute } from "./layout/page-route.ts";
import { SettingsLayout } from "./pages/settings/SettingsLayout.tsx";

function NotFound() {
  return (
    <Page header={<PageHeader title="Нет такой страницы" />}>
      <EmptyState
        title="Страница не найдена"
        description="Проверьте адрес или выберите раздел в меню слева."
        action={
          <div className="flex gap-2">
            <Button asChild>
              <Link to="/" className="text-primary-foreground! no-underline">
                На главную
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link to="/projects" className="text-foreground! no-underline">
                К проектам
              </Link>
            </Button>
          </div>
        }
      />
    </Page>
  );
}

const toRoute = (page: PageRoute): RouteObject =>
  page.path === "" ? { index: true, element: page.element } : { path: page.path, element: page.element };

/**
 * Дерево маршрутов из описаний страниц: всё внутри общей рамки сайта; страницы с `shell: "settings"` —
 * под вкладками «Настроек» (одна страница со вкладками, вкладки живут по прежним адресам).
 */
export function buildPageRoutes(pages: readonly PageRoute[]): RouteObject[] {
  return [
    {
      path: "/",
      element: <Layout />,
      children: [
        ...pages.filter((p) => p.shell === undefined).map(toRoute),
        { element: <SettingsLayout />, children: pages.filter((p) => p.shell === "settings").map(toRoute) },
        { path: "*", element: <NotFound /> },
      ],
    },
  ];
}

const pageRoutes: RouteObject[] = buildPageRoutes(PAGES);

function ModalRouteContent() {
  const location = useLocation();
  const state = panelState(location.state);
  const background = useRoutes(pageRoutes, state?.background ?? location);
  const panel = useRoutes([{ path: "/p/:pid/tasks/:id", element: <TaskPanel /> }, { path: "*", element: null }], location);
  return <PanelNavigation.Provider value={state}>{background}{state ? panel : null}</PanelNavigation.Provider>;
}

function ModalRoutes() {
  // Each location must match from the root: otherwise the real task's pid/id
  // leak into the background (notably the all-project board) through parent params.
  return <UNSAFE_RouteContext.Provider value={{ matches: [], outlet: null, isDataRoute: false }}>
    <ModalRouteContent />
  </UNSAFE_RouteContext.Provider>;
}

// Keep the data router's route manifest (including params) available to navigation
// and tooling; the root renders the same tree against the background location.
export const routes: RouteObject[] = [{ ...pageRoutes[0], element: <ModalRoutes /> }];
