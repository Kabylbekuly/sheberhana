import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { GaugeIcon, InboxIcon, SearchIcon } from "lucide-react";
import { QUOTA_WARN_SHARE } from "@sheberhana/shared";
import type { Quota } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { isMac } from "@/components/app";
import { plural, t } from "@/i18n";
import { getDashboard, getQuota, qk } from "../api.ts";
import { money, pct } from "../format.ts";
import { waitingTotal } from "../pages/dashboard/overview/waiting.ts";

/** «работает» после числа исполнителей: 1, 21 — «работает», иначе «работают». */
function working(n: number): string {
  return plural(n, "работает", "работают", "работают");
}

const PILL =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2 text-[13px] whitespace-nowrap no-underline tabular-nums text-muted-foreground! transition-colors hover:bg-accent hover:text-foreground! hover:no-underline";

/** Порог «лимит почти кончился» в процентах недели; с этой доли и выше — красный. */
const QUOTA_WARN_PCT = QUOTA_WARN_SHARE * 100;
const QUOTA_OVER_PCT = 95;

/** «2026-12-04 17:00:00» → «04.12 17:00». */
function shortTime(s: string): string {
  return `${s.slice(8, 10)}.${s.slice(5, 7)} ${s.slice(11, 16)}`;
}

/** Самый занятый за неделю движок: его доля и время сброса; без процентов — null. */
function busiestWeek(quota: Quota | undefined): { engine: string; used: number; resets: string | null; over: boolean } | null {
  let best: { engine: string; used: number; resets: string | null; over: boolean } | null = null;
  for (const e of quota?.engines ?? []) {
    const used = e.week.used_pct;
    if (used == null || (best && best.used >= used)) continue;
    best = { engine: e.engine, used, resets: e.week.resets_at, over: e.level === "over" || e.week.level === "over" };
  }
  return best;
}

/** Недельный лимит — только когда почти кончился (≥ 80 %): жёлтый, с 95 % или при отказе — красный. */
function QuotaStatus() {
  const quota = useQuery({ queryKey: qk.quota(), queryFn: getQuota });
  const week = busiestWeek(quota.data);
  if (!week || week.used < QUOTA_WARN_PCT) return null;
  const over = week.over || week.used >= QUOTA_OVER_PCT;
  const text = week.resets
    ? t("Недельный лимит {engine}: использовано {used}, сброс {when}", { engine: week.engine, used: pct(week.used), when: shortTime(week.resets) })
    : t("Недельный лимит {engine}: использовано {used}", { engine: week.engine, used: pct(week.used) });
  return (
    <Link
      to="/usage"
      data-slot="quota-status"
      data-tone={over ? "over" : "warn"}
      aria-label={text}
      title={text}
      className={cn(
        PILL,
        "font-medium",
        over
          ? "bg-destructive/12 text-destructive! hover:bg-destructive/18 hover:text-destructive!"
          : "bg-warning/12 text-warning! hover:bg-warning/18 hover:text-warning!",
      )}
    >
      <GaugeIcon aria-hidden="true" className="size-3.5" />
      <span className="max-md:hidden">{t("лимит")}</span> {pct(week.used)}
    </Link>
  );
}

/**
 * Правая часть шапки, одна на все страницы. Только то, что требует внимания:
 * кто работает (есть исполнители — «● 2 работают», ведёт на «Исполнителей» проекта), почти кончившийся
 * недельный лимит и «Ждёт меня» (когда там что-то есть). Поиск, проекты и уведомления — в боковом меню;
 * на телефоне меню спрятано, поэтому поиск остаётся в шапке.
 * С проектом — его исполнители; без проекта — по всем проектам, ссылка на «Сегодня».
 */
export function HeaderStatus({ pid, onSearch }: { pid: number | null; onSearch: () => void }) {
  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const mac = isMac();
  const search = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={t("Поиск")}
      aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
      title={t("Поиск и команды")}
      onClick={onSearch}
      className="h-8 gap-2 border-border bg-card px-2 text-muted-foreground shadow-none md:hidden"
    >
      <SearchIcon aria-hidden="true" />
    </Button>
  );

  const liveTo = pid === null ? "/today" : `/p/${pid}/agents`;
  if (!dash.data) {
    return (
      <>
        {search}
        {dash.isError ? (
          <Link
            to={liveTo}
            data-slot="live-status"
            aria-label={t("Живой статус: нет данных")}
            title={t("Не удалось загрузить: {error}", { error: dash.error.message })}
            className={PILL}
          >
            {t("нет данных")}
          </Link>
        ) : null}
        <QuotaStatus />
      </>
    );
  }

  const project = pid === null ? undefined : dash.data.projects.find((p) => p.id === pid);
  // проект из адреса, которого нет на панели (отключён): чужих чисел не показываем
  const known = pid === null || project !== undefined;
  const agents = project ? project.agents.length : pid === null ? dash.data.totals.agents : 0;
  const cost = project ? project.usage_today.cost_usd : pid === null ? dash.data.totals.usage_today.cost_usd : 0;
  const waiting = waitingTotal(dash.data.projects);
  const work = `${agents} ${working(agents)}`;
  const where = pid === null ? t("все проекты") : (project?.name ?? t("проект {pid}", { pid }));

  return (
    <>
      {search}
      {known && agents > 0 ? (
        <Link
          to={liveTo}
          data-slot="live-status"
          data-live="true"
          aria-label={t("Живой статус, {where}: {work}", { where, work })}
          title={t("{where}: {work}, расход сегодня {cost}", { where, work, cost: money(cost) })}
          className={PILL}
        >
          <span aria-hidden="true" className="relative flex size-2">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-50 motion-reduce:hidden" />
            <span className="relative inline-flex size-2 rounded-full bg-success" />
          </span>
          <span className="text-foreground">
            {agents}
            <span className="max-md:hidden"> {working(agents)}</span>
          </span>
        </Link>
      ) : null}
      <QuotaStatus />
      {waiting > 0 ? (
        <Link
          to="/"
          data-slot="waiting-count"
          data-tone="attention"
          aria-label={t("Ждёт меня: {n}", { n: waiting })}
          title={t("Ждёт меня: {n}", { n: waiting })}
          className={cn(PILL, "bg-signal font-semibold text-signal-foreground! hover:bg-signal/88 hover:text-signal-foreground!")}
        >
          <InboxIcon aria-hidden="true" className="size-3.5" />
          {waiting}
        </Link>
      ) : null}
    </>
  );
}
