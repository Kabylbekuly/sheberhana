import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link, Outlet, useLocation, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { MonitorIcon, MoonIcon, PanelLeftIcon, SearchIcon, SquareKanbanIcon, SunIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { IconButton, PageChromeContext, isMac, type PageChrome } from "@/components/app";
import type { DashboardProject } from "@sheberhana/shared";
import { ProjectTree } from "../components/project-tree/index.ts";
import { fetchHealth, getDashboard, listProjects, qk } from "../api.ts";
import { useEventsStatus } from "../events.ts";
import { waitingTotal } from "../pages/dashboard/overview/waiting.ts";
import { useBrowserNotifications } from "../pages/notifications/browser.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import { ShortcutsDialog } from "./ShortcutsDialog.tsx";
import { HeaderStatus } from "./HeaderStatus.tsx";
import { NotificationsBell } from "./NotificationsBell.tsx";
import { ALL_BOARD_URL, navGroups, sidebarBottom } from "./nav.ts";
import type { NavGroup, NavStats } from "./nav.ts";
import { under } from "./page-route.ts";
import { loadLastProject, saveLastProject } from "./project.ts";
import { PersonProjectSwitcher, PersonStatus, personNavGroups } from "./PersonChrome.tsx";
import { OwnerOnlyPage, SignInScreen } from "../auth/screens.tsx";
import { isPerson, personPath, useViewer } from "../auth/viewer.ts";
import type { Viewer } from "../auth/viewer.ts";
import { THEME_LABEL, THEME_ORDER, applyTheme, loadTheme, useTheme } from "./theme.ts";
import type { ThemeChoice } from "./theme.ts";
import { LANGUAGES, language, setLanguage, t } from "../i18n/index.ts";
import type { Lang } from "../i18n/index.ts";
import { AssistantBar } from "../components/assistant/AssistantBar.tsx";
import { PlanUsageButton } from "../components/plan-usage/PlanUsage.tsx";
import { LookAroundBadge } from "../components/look-around/LookAround.tsx";

const THEME_ICON: Record<ThemeChoice, typeof SunIcon> = { dark: MoonIcon, light: SunIcon, system: MonitorIcon };

/** Базовое правило `a` красит ссылки акцентом — в меню задаём свой цвет. */
const LINK_COLOR = "text-sidebar-foreground hover:text-sidebar-accent-foreground data-[active=true]:text-sidebar-accent-foreground";

/** Активность пункта общей доски всех проектов (доска проекта `/p/:pid` сюда не относится). */
const isAllBoard = under(ALL_BOARD_URL);

/** Числа проекта для счётчиков: в работе и на проверке, живые исполнители. */
function statsOf(p: DashboardProject | undefined): { inFlight: number; agents: number } {
  return { inFlight: p ? p.counts.work + p.counts.review : 0, agents: p ? p.agents.length : 0 };
}

type Tone = "ok" | "warn" | "wait";

const DOT: Record<Tone, string> = { ok: "bg-success", warn: "bg-warning", wait: "bg-muted-foreground" };

/** Строка состояния внизу меню; в свёрнутом меню — цветная точка с подсказкой. */
function StatusLine({ tone, text, details }: { tone: Tone; text: string; details?: string }) {
  const { state, isMobile } = useSidebar();
  const collapsed = state === "collapsed" && !isMobile;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          data-tone={tone}
          className="flex min-h-6 items-center gap-2 px-2 py-0.5 text-xs text-sidebar-foreground/70 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
        >
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", DOT[tone])} />
          <span className="truncate group-data-[collapsible=icon]:hidden">{text}</span>
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" hidden={!collapsed && !details}>
        {collapsed && details ? `${text} · ${details}` : (details ?? text)}
      </TooltipContent>
    </Tooltip>
  );
}

/** Одна строка состояния; подробности (версия, схема базы, события) — в подсказке. */
function ServiceStatus() {
  const health = useQuery({ queryKey: ["health"], queryFn: fetchHealth, refetchInterval: 5000, retry: false });
  const events = useEventsStatus();
  const eventsDown = events !== "online";
  if (health.data) {
    const vars = { version: health.data.version, schema: health.data.db.schemaVersion };
    const details = eventsDown
      ? t("v{version} · схема БД {schema} · события: нет связи", vars)
      : t("v{version} · схема БД {schema} · события: онлайн", vars);
    return eventsDown ? (
      <StatusLine tone="warn" text={t("сервис работает · события: нет связи")} details={details} />
    ) : (
      <StatusLine tone="ok" text={t("сервис работает")} details={details} />
    );
  }
  if (health.isError) {
    const error = health.error.message;
    const text = eventsDown ? t("сервис недоступен: {error} · события: нет связи", { error }) : t("сервис недоступен: {error}", { error });
    return <StatusLine tone="warn" text={text} details={text} />;
  }
  return <StatusLine tone="wait" text={t("подключаюсь…")} />;
}

/** Счётчики меню — из панели (тот же запрос и обновление). */
function useDashboard(enabled = true) {
  return useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard, enabled });
}

/** Тема и язык — кнопка-значок в шапке меню рядом с логотипом, а не пункт меню. */
function ThemeMenu() {
  const { choice, setChoice } = useTheme();
  const Icon = THEME_ICON[choice];
  const label = t("Тема: {name}", { name: THEME_LABEL[choice] });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t("Тема")}
          title={label}
          data-slot="theme-button"
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none group-data-[collapsible=icon]:hidden [&_svg]:size-4"
        >
          <Icon aria-hidden="true" />
          <span className="sr-only">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" className="min-w-48">
        <DropdownMenuLabel className="text-xs text-muted-foreground">{t("Тема")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={choice} onValueChange={(v) => setChoice(v as ThemeChoice)}>
          {THEME_ORDER.map((c) => (
            <DropdownMenuRadioItem key={c} value={c}>
              {THEME_LABEL[c]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {/* название языка — всегда на нём самом: так его найдёт тот, кто не читает текущий */}
        <DropdownMenuLabel className="text-xs text-muted-foreground">{t("Язык")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={language()} onValueChange={(v) => setLanguage(v as Lang)}>
          {LANGUAGES.map((l) => (
            <DropdownMenuRadioItem key={l.id} value={l.id} lang={l.id}>
              {l.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Одна группа меню: пункты со счётчиками. */
function NavGroupView({ group, extra }: { group: NavGroup; extra?: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <SidebarGroup data-group={group.id} className={group.place === "footer" ? "p-0" : undefined}>
      <SidebarGroupContent>
        <SidebarMenu>
          {group.items.map((item) => {
            const active = item.active(pathname);
            const b = item.badge;
            return (
              <SidebarMenuItem key={item.to}>
                <SidebarMenuButton
                  asChild
                  isActive={active}
                  tooltip={b ? `${item.label}: ${b.count}` : item.label}
                  className={LINK_COLOR}
                >
                  <Link to={item.to} aria-current={active ? "page" : undefined}>
                    <item.icon aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </SidebarMenuButton>
                {b ? (
                  <>
                    <SidebarMenuBadge
                      data-tone={b.tone}
                      className={cn(
                        "gap-1",
                        b.tone === "attention" &&
                          "bg-signal font-semibold text-signal-foreground peer-hover/menu-button:text-signal-foreground peer-data-[active=true]/menu-button:text-signal-foreground",
                      )}
                    >
                      {b.live ? <span aria-hidden="true" className="size-1.5 rounded-full bg-success" /> : null}
                      {b.count}
                    </SidebarMenuBadge>
                    <span
                      aria-hidden="true"
                      data-slot="nav-badge-dot"
                      className={cn(
                        "pointer-events-none absolute top-1 right-1 hidden size-2 rounded-full group-data-[collapsible=icon]:block",
                        b.tone === "attention" ? "bg-signal" : "bg-success",
                      )}
                    />
                  </>
                ) : null}
              </SidebarMenuItem>
            );
          })}
          {extra}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

function AppSidebar({ pid, onSearch, viewer }: { pid: number | null; onSearch: () => void; viewer: Viewer }) {
  const { pathname } = useLocation();
  const { state, isMobile, toggleSidebar, setOpenMobile } = useSidebar();
  const person = isPerson(viewer) ? viewer.me : null;
  // панель — только владельцу: человеку со своим входом сервис её не отдаёт
  const dash = useDashboard(person === null).data;
  const stats: NavStats | undefined = dash
    ? { waiting: waitingTotal(dash.projects), ideas: dash.ideas_waiting ?? 0, ...statsOf(dash.projects.find((p) => p.id === pid)) }
    : undefined;
  // меню владельца — дерево проектов и низ «Ждёт меня · Расход · Настройки»; у человека со входом — его разделы
  const groups = person ? personNavGroups(navGroups(pid, stats)) : [];
  const bottom: NavGroup = { id: "footer", place: "footer", items: person ? [] : sidebarBottom(pid, stats) };
  const mac = isMac();
  const toggleLabel = state === "collapsed" ? t("Развернуть меню") : t("Свернуть меню");
  const boardActive = isAllBoard(pathname);

  // на телефоне меню — выезжающая панель: после перехода закрываем её
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    if (isMobile) setOpenMobile(false);
  }, [pathname, isMobile, setOpenMobile]);

  const view = (g: NavGroup, extra?: ReactNode) => <NavGroupView key={g.id} group={g} extra={extra} />;

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <div className="flex h-8 items-center gap-1 pl-1.5 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:pl-0">
          <LogoMark className="group-data-[collapsible=icon]:hidden" />
          {/* логотип — не заголовок: единственный <h1> страницы — её заголовок в шапке */}
          <div
            data-slot="logo"
            className="m-0 flex-1 pl-1.5 font-display text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground lowercase group-data-[collapsible=icon]:sr-only"
          >
            SHEBERHANA
          </div>
          {/* в свёрнутом меню значков темы и уведомлений нет: они — в палитре команд; уведомления — только владельцу */}
          {person ? null : (
            <NotificationsBell
              align="start"
              className="relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none group-data-[collapsible=icon]:hidden [&_svg]:size-4"
            />
          )}
          <ThemeMenu />
          <IconButton
            label={`${toggleLabel} (${mac ? "⌘" : "Ctrl+"}B)`}
            icon={<PanelLeftIcon />}
            onClick={toggleSidebar}
            className="text-sidebar-foreground"
          />
        </div>
        <SidebarMenu>
          {person ? (
            <SidebarMenuItem>
              <PersonProjectSwitcher pid={pid} me={person} />
            </SidebarMenuItem>
          ) : null}
          <SidebarMenuItem>
            <SidebarMenuButton
              aria-label={t("Поиск и команды")}
              aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
              tooltip={t("Поиск и команды")}
              onClick={onSearch}
            >
              <SearchIcon />
              <span className="flex-1">{t("Поиск и команды")}</span>
              <Kbd className="group-data-[collapsible=icon]:hidden">{mac ? "⌘K" : "Ctrl K"}</Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {person ? null : (
            <SidebarMenuItem>
              <SidebarMenuButton asChild isActive={boardActive} tooltip={t("Доска")} className={LINK_COLOR}>
                <Link to={ALL_BOARD_URL} aria-current={boardActive ? "page" : undefined}>
                  <SquareKanbanIcon aria-hidden="true" />
                  <span>{t("Доска")}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label={t("Разделы")}>
          {person ? (
            groups.filter((g) => g.place === "main").map((g) => view(g))
          ) : (
            <SidebarGroup data-group="projects">
              <SidebarGroupContent>
                <ProjectTree pid={pid} />
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </nav>
      </SidebarContent>
      {person ? null : (
        <SidebarFooter>
          <nav aria-label={t("Расход и настройки")} className="flex flex-col gap-1">
            {view(bottom)}
          </nav>
          {/* лимиты подписок провайдеров — как строка «Использование» в Orca */}
          <PlanUsageButton />
          {/* «Осмотр»: сколько дел предлагает сервис — ссылка на блок сверху «Ждёт меня» */}
          <LookAroundBadge />
          <ServiceStatus />
        </SidebarFooter>
      )}
      <SidebarRail />
    </Sidebar>
  );
}

/** На телефоне меню — выезжающая панель: строка сверху с кнопкой меню и названием. */
function MobileBar({ hidden }: { hidden: boolean }) {
  const { isMobile, toggleSidebar } = useSidebar();
  if (!isMobile || hidden) return null;
  return (
    <div data-slot="mobile-bar" className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-2">
      <IconButton label={t("Меню")} icon={<PanelLeftIcon />} onClick={toggleSidebar} />
      <div data-slot="logo" className="m-0 font-display text-sm font-semibold text-muted-foreground lowercase">
        SHEBERHANA
      </div>
    </div>
  );
}

/** Кнопка меню в шапке страницы на телефоне: одна строка сверху вместо двух. */
function MobileMenuButton() {
  const { isMobile, toggleSidebar } = useSidebar();
  if (!isMobile) return null;
  return <IconButton label={t("Меню")} icon={<PanelLeftIcon />} onClick={toggleSidebar} className="-ml-1.5 shrink-0" />;
}

/** Знак sheberhana: ветка задачи уходит от main к открытому коммиту — на плитке сигнального цвета (как public/icon.svg). */
function LogoMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 64 64" className={cn("size-5 shrink-0", className)}>
      <rect width="64" height="64" rx="15" className="fill-signal" />
      <path
        d="M12 44H52M20 44C28 44 28 22 36 22H44"
        fill="none"
        strokeWidth="6"
        strokeLinecap="round"
        className="stroke-signal-foreground"
      />
      <circle cx="44" cy="22" r="6" strokeWidth="5" className="fill-signal stroke-signal-foreground" />
    </svg>
  );
}

/**
 * Каркас: боковое меню (поиск, «Доска» всех проектов, дерево проектов с чатами, «Доской» и «Документами»; внизу «Ждёт меня», «Расход»,
 * «Настройки» и состояние сервиса), палитра команд, уведомления; страница — в `<Outlet/>`. Остальные разделы — по адресу и через ⌘K.
 *
 * Вход (SPR-46-WEB-LOGIN): страница ссылки `/login/<код>` — без меню и шапки; без сессии и без токена владельца —
 * экран «Войдите»; человеку со своим входом — только его разделы и проекты, кто вошёл и «Выйти» в шапке.
 * Пока не известно, кто открыл сайт, всё рисуется как раньше.
 */
export function Layout() {
  const { pathname } = useLocation();
  const viewer = useViewer();
  if (pathname.startsWith("/login/")) return <Outlet />;
  if (viewer.kind === "signed-out") return <SignInScreen />;
  return <Shell viewer={viewer} />;
}

function Shell({ viewer }: { viewer: Viewer }) {
  const { pathname } = useLocation();
  const params = useParams();
  const pid = params.pid && /^\d+$/.test(params.pid) ? Number(params.pid) : null;
  // Вне проекта (панель, общие разделы) — последний открытый проект, если он ещё есть в списке.
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const last = pid === null ? loadLastProject() : null;
  const menuPid = pid ?? (last !== null && projects.data?.some((p) => p.id === last) ? last : null);
  const { resolved } = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  // сколько шапок страниц сейчас на экране: есть шапка — кнопка меню в ней, запасная полоса не нужна
  const [headers, setHeaders] = useState(0);
  const headerMounted = useCallback(() => {
    setHeaders((n) => n + 1);
    return () => setHeaders((n) => n - 1);
  }, []);
  const returnFocus = useRef<HTMLElement | null>(null);
  // при скрытой вкладке важные события приходят уведомлением браузера
  useBrowserNotifications();

  // У палитры нет DialogTrigger, и Radix при закрытии некуда вернуть фокус — возвращаем сами.
  const onPaletteChange = useCallback((open: boolean) => {
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else {
      const el = returnFocus.current;
      returnFocus.current = null;
      setTimeout(() => {
        if (el && el.isConnected && el !== document.body) el.focus();
      }, 0);
    }
    setPaletteOpen(open);
  }, []);

  // main.tsx ставит тему до рендера; здесь — на случай рендера без него (тесты страниц)
  useLayoutEffect(() => {
    applyTheme(loadTheme());
  }, []);

  useEffect(() => {
    if (pid !== null) saveLastProject(pid);
  }, [pid]);

  // шапка страницы берёт отсюда имя проекта для пути и общую правую часть
  const list = projects.data;
  const person = isPerson(viewer) ? viewer.me : null;
  const chrome = useMemo<PageChrome>(
    () => ({
      projectName: (id) => list?.find((p) => p.id === id)?.name,
      status: person ? (
        <PersonStatus pid={menuPid} me={person} onSearch={() => onPaletteChange(true)} />
      ) : (
        <HeaderStatus pid={menuPid} onSearch={() => onPaletteChange(true)} />
      ),
      menu: <MobileMenuButton />,
      headerMounted,
    }),
    [list, menuPid, onPaletteChange, headerMounted, person],
  );

  return (
    <SidebarProvider className="h-svh overflow-hidden">
      <AppSidebar pid={menuPid} onSearch={() => onPaletteChange(true)} viewer={viewer} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <MobileBar hidden={headers > 0} />
        <SidebarInset className="min-h-0 overflow-auto">
          <PageChromeContext value={chrome}>
            {person && !personPath(pathname) ? <OwnerOnlyPage /> : <Outlet />}
          </PageChromeContext>
        </SidebarInset>
        {/* помощник — кнопка в правом нижнем углу страниц проекта (не в чате проекта и не у человека со своим входом) */}
        {pid !== null && !person ? <AssistantBar pid={pid} pathname={pathname} /> : null}
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={onPaletteChange} pid={menuPid} person={person !== null} />
      <ShortcutsDialog />
      <Toaster theme={resolved} position="bottom-right" />
    </SidebarProvider>
  );
}
