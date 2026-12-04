import { useRef, type KeyboardEvent } from "react";
import { Link, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { getDashboard, qk } from "../../api.ts";

export type ProjectTab = "overview" | "kb" | "plans" | "orchestra" | "tasks" | "history";

export const PROJECT_TABS: { id: ProjectTab; label: string }[] = [
  { id: "overview", label: t("Обзор") },
  { id: "kb", label: t("База знаний") },
  { id: "plans", label: t("Планы") },
  { id: "orchestra", label: t("Оркестр") },
  { id: "tasks", label: t("Доска") },
  { id: "history", label: t("История") },
];

/** Адрес вкладки проекта. «Доска» — задачи проекта по колонкам, на `/p/:pid`. */
export function projectTabUrl(pid: number, tab: ProjectTab): string {
  switch (tab) {
    case "overview":
      return `/p/${pid}/overview`;
    case "kb":
      return `/p/${pid}/kb`;
    case "plans":
      return `/p/${pid}/plans`;
    case "orchestra":
      return `/p/${pid}/orchestras`;
    case "history":
      return `/p/${pid}/history`;
    default:
      return `/p/${pid}`;
  }
}

const under = (base: string, p: string) => p === base || p.startsWith(base + "/");

/** Какая вкладка активна на адресе; `null` — страница вне вкладок («Исполнители»). */
export function activeProjectTab(pid: number, pathname: string): ProjectTab | null {
  const base = `/p/${pid}`;
  if (!under(base, pathname)) return null;
  if (under(`${base}/overview`, pathname)) return "overview";
  if (under(`${base}/kb`, pathname)) return "kb";
  if (under(`${base}/plans`, pathname)) return "plans";
  if (under(`${base}/orchestras`, pathname)) return "orchestra";
  if (under(`${base}/history`, pathname) || under(`${base}/day`, pathname)) return "history";
  if (under(`${base}/agents`, pathname)) return null;
  return "tasks";
}

/**
 * Полоса вкладок проекта: Обзор · База знаний · Планы · Оркестр · Доска · История, справа — «Исполнители» со счётчиком живых.
 * Это навигация со ссылками (`aria-current="page"` у активной); стрелки, Home и End двигают фокус по полосе.
 */
export function ProjectTabs({ pid }: { pid: number }) {
  const { pathname } = useLocation();
  const active = activeProjectTab(pid, pathname);
  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const live = dash.data?.projects.find((p) => p.id === pid)?.agents.length ?? 0;
  const ref = useRef<HTMLElement>(null);
  const runs = `/p/${pid}/agents`;
  const runsActive = active === null && under(runs, pathname);

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const links = [...(ref.current?.querySelectorAll<HTMLAnchorElement>("a[data-tab]") ?? [])];
    if (links.length === 0) return;
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    let next = at;
    if (e.key === "ArrowRight") next = (at + 1) % links.length;
    else if (e.key === "ArrowLeft") next = (at - 1 + links.length) % links.length;
    else if (e.key === "Home") next = 0;
    else next = links.length - 1;
    e.preventDefault();
    links[next]?.focus();
  }

  return (
    <nav
      ref={ref}
      aria-label={t("Вкладки проекта")}
      data-slot="project-tabs"
      onKeyDown={onKeyDown}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-background px-3 [scrollbar-width:none] md:px-4"
    >
      <ul className="m-0 flex list-none items-center gap-1 p-0">
        {PROJECT_TABS.map((tab) => {
          const on = active === tab.id;
          return (
            <li key={tab.id}>
              <Link
                to={projectTabUrl(pid, tab.id)}
                data-tab={tab.id}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "-mb-px inline-flex min-h-10 items-center border-b-2 px-2.5 text-[13px] font-medium whitespace-nowrap no-underline outline-none hover:no-underline focus-visible:ring-2 focus-visible:ring-ring",
                  on
                    ? "border-primary text-foreground!"
                    : "border-transparent text-muted-foreground! hover:text-foreground!",
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
      <Link
        to={runs}
        aria-current={runsActive ? "page" : undefined}
        className={cn(
          "ml-auto inline-flex min-h-9 items-center gap-1.5 text-xs whitespace-nowrap no-underline",
          runsActive ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
      >
        {t("Исполнители")}
        {live > 0 ? (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
            <span data-slot="live-count">{live}</span>
            <span className="sr-only">{t("работают")}</span>
          </span>
        ) : null}
      </Link>
    </nav>
  );
}
