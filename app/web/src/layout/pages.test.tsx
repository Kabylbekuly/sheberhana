// Новая страница — один новый файл `pages/<имя>/route.tsx`: маршрут, пункт меню, палитра и путь шапки
// появляются без правки `routes.tsx`, `nav.ts` и `path.ts`. Проверяется на временном модуле.
import { afterEach, expect, test } from "vitest";
import { matchRoutes, type RouteObject } from "react-router";
import { ChartBarIcon, FlaskConicalIcon } from "lucide-react";
import { buildPageRoutes } from "../routes.tsx";
import { navGroups, navItems, MAIN_NAV_LIMIT } from "./nav.ts";
import { collectPages, navBadge, type PageRoute } from "./page-route.ts";
import { PAGES } from "./pages.ts";
import { declaredPath, pagePath, registerPagePaths } from "./path.ts";

afterEach(() => {
  registerPagePaths(PAGES);
});

/** Временный модуль страницы — то, что лежало бы в `pages/reports/route.tsx`. */
const REPORTS = {
  routes: [
    {
      path: "reports",
      element: <h1>стр:reports</h1>,
      title: "Отчёты",
      nav: { group: "main", label: "Отчёты", icon: ChartBarIcon, order: 45, badge: (s) => navBadge(s?.waiting ?? 0, "normal") },
    },
    {
      path: "p/:pid/reports/:id",
      element: <h1>стр:report</h1>,
      title: (c) => c.names.object ?? `Отчёт №${c.params.id}`,
      crumbs: (c) => [{ label: "Отчёты", to: `/reports?project=${c.pid}` }],
    },
  ] satisfies PageRoute[],
};

/** Все настоящие модули страниц и временный — как если бы файл добавили в папку. */
const real = import.meta.glob("../pages/*/route.tsx", { eager: true });
const withReports = () => collectPages({ ...real, "../pages/reports/route.tsx": REPORTS }, []);

const leaf = (routes: RouteObject[], url: string) => matchRoutes(routes, url)?.at(-1)?.route;

test("в каждой папке страницы с адресом лежит route.tsx; описаний больше тридцати", () => {
  expect(Object.keys(real).length).toBeGreaterThan(25);
  expect(PAGES.length).toBeGreaterThan(40);
  for (const file of Object.keys(real)) expect(file).toMatch(/^\.\.\/pages\/[a-z-]+\/route\.tsx$/);
});

test("новая страница одним файлом: маршрут появляется сам", () => {
  const routes = buildPageRoutes(withReports());
  expect(leaf(routes, "/reports")?.path).toBe("reports");
  expect(leaf(routes, "/p/7/reports/3")?.path).toBe("p/:pid/reports/:id");
  // без временного модуля такого адреса нет
  expect(leaf(buildPageRoutes(PAGES), "/reports")?.path).toBe("*");
  // прежние адреса на месте
  expect(leaf(routes, "/p/7/kb/3")?.path).toBe("p/:pid/kb/:page");
  expect(leaf(routes, "/nope")?.path).toBe("*");
});

test("новая страница одним файлом: пункт меню встаёт по order, счётчик и активность работают", () => {
  const pages = withReports();
  const main = navGroups(7, { waiting: 2, inFlight: 0, agents: 0 }, pages)[0]!;
  expect(main.items.map((i) => i.label)).toEqual(["Ждёт меня", "Доска", "Отчёты", "Документы", "База знаний", "Поиск по запускам"]);
  const item = main.items.find((i) => i.label === "Отчёты")!;
  expect(item.to).toBe("/reports");
  expect(item.badge).toEqual({ count: 2, tone: "normal" });
  expect(item.active("/reports")).toBe(true);
  expect(item.active("/reports/2026")).toBe(true);
  expect(item.active("/p/7/docs")).toBe(false);
  // палитра команд знает новый пункт, меню без временного модуля — прежнее и укладывается в предел
  expect(navItems(7, pages).map((i) => i.label)).toContain("Отчёты");
  const realMain = navGroups(7)[0]!.items;
  expect(realMain.map((i) => i.label)).toEqual(["Ждёт меня", "Доска", "Документы", "База знаний", "Поиск по запускам"]);
  expect(realMain.length).toBeLessThanOrEqual(MAIN_NAV_LIMIT);
});

test("новая страница одним файлом: путь шапки — из её описания, прежние страницы — как были", () => {
  const pages = withReports();
  expect(declaredPath("/reports", {}, pages)).toEqual({ crumbs: [], title: "Отчёты", pid: null });
  expect(declaredPath("/p/7/reports/3", { project: "sheberhana" }, pages)).toEqual({
    crumbs: [
      { label: "sheberhana", to: "/p/7/overview" },
      { label: "Отчёты", to: "/reports?project=7" },
    ],
    title: "Отчёт №3",
    pid: 7,
  });
  expect(declaredPath("/p/x/reports/3", {}, pages)).toBeNull();
  expect(declaredPath("/reports/more", {}, pages)).toBeNull();

  expect(pagePath("/reports").title).toBe("Нет такой страницы");
  registerPagePaths(pages);
  expect(pagePath("/reports").title).toBe("Отчёты");
  expect(pagePath("/p/7/reports/3", { object: "Недельный" }).title).toBe("Недельный");
  expect(pagePath("/p/7/kb/3").title).toBe("Страница 3");
  expect(pagePath("/models").title).toBe("Модели");
});

test("из двух описаний, подходящих к адресу, берётся более точное", () => {
  const pages: PageRoute[] = [
    { path: "lab/:id", element: null, title: (c) => `Опыт ${c.params.id}` },
    { path: "lab/new", element: null, title: "Новый опыт" },
  ];
  expect(declaredPath("/lab/new", {}, pages)?.title).toBe("Новый опыт");
  expect(declaredPath("/lab/%D0%90", {}, pages)?.title).toBe("Опыт А");
});

test("пункт страницы проекта без проекта не показывается; свой адрес пункта — через to", () => {
  const pages: PageRoute[] = [
    { path: "p/:pid/lab", element: null, nav: { group: "main", label: "Опыты", icon: FlaskConicalIcon, order: 1 } },
    { path: "lab/:id", element: null, nav: { group: "footer", label: "Без адреса", icon: FlaskConicalIcon, order: 1 } },
    { path: "lab", element: null, nav: { group: "palette", label: "Все опыты", icon: FlaskConicalIcon, order: 1, to: () => "/lab?all=1" } },
  ];
  expect(navGroups(null, undefined, pages)[0]!.items).toEqual([]);
  expect(navGroups(3, undefined, pages)[0]!.items.map((i) => i.to)).toEqual(["/p/3/lab"]);
  // адрес с параметром, которого меню не знает, — пункта нет
  expect(navGroups(3, undefined, pages)[1]!.items).toEqual([]);
  expect(navItems(null, pages).map((i) => [i.label, i.to])).toEqual([["Все опыты", "/lab?all=1"]]);
});

test("сборка страниц: файл без описания и адрес, описанный дважды, — ошибка сразу", () => {
  expect(() => collectPages({ "../pages/empty/route.tsx": {} })).toThrow(/empty\/route\.tsx: нет описания страницы/);
  const a = { route: { path: "same", element: null } };
  expect(() => collectPages({ "../pages/a/route.tsx": a, "../pages/b/route.tsx": a })).toThrow(/«\/same» описан дважды/);
  expect(() => collectPages({ "../pages/a/route.tsx": a }, [{ path: "same", element: null }])).toThrow(/описан дважды/);
  // порядок — по имени файла, а не по порядку ключей
  const b = { route: { path: "other", element: null } };
  expect(collectPages({ "../pages/b/route.tsx": b, "../pages/a/route.tsx": a }).map((p) => p.path)).toEqual(["same", "other"]);
});
