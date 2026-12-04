import { t } from "@/i18n";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { EngineQuota, QuotaLevel, QuotaPeriod } from "@sheberhana/shared";
import { getQuota, qk } from "../../../api.ts";
import { money, parseTime, pct, tokens } from "../../../format.ts";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/app";

const TILES_GRID = "grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(240px,1fr))]";

const pad = (n: number) => String(n).padStart(2, "0");

/** «в 15:00», на другой день — «15.11 в 15:00». */
function clock(at: Date, cur: Date, withAt = true): string {
  const hm = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const same = at.getFullYear() === cur.getFullYear() && at.getMonth() === cur.getMonth() && at.getDate() === cur.getDate();
  const date = `${pad(at.getDate())}.${pad(at.getMonth() + 1)}`;
  if (!withAt) return same ? hm : `${date} ${hm}`;
  return same ? t("в {time}", { time: hm }) : t("{date} в {time}", { date, time: hm });
}

/** «сброс через 2 ч 15 мин (в 15:00)». */
function resetText(resetsAt: string, now: string): string {
  const at = parseTime(resetsAt);
  const cur = parseTime(now);
  if (Number.isNaN(at.getTime()) || Number.isNaN(cur.getTime())) return t("сброс {time}", { time: resetsAt });
  const min = Math.max(0, Math.ceil((at.getTime() - cur.getTime()) / 60000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  const left = h > 0 ? t("{h} ч {m} мин", { h, m: pad(m) }) : t("{m} мин", { m });
  return t("сброс через {left} ({time})", { left, time: clock(at, cur) });
}

/** «15:00» или «15.11 15:00». */
function untilText(until: string, now: string): string {
  const at = parseTime(until);
  const cur = parseTime(now);
  if (Number.isNaN(at.getTime()) || Number.isNaN(cur.getTime())) return until;
  return clock(at, cur, false);
}

function hasLimit(p: QuotaPeriod): boolean {
  return p.limit_tokens !== null || p.limit_usd !== null;
}

function Bar({ share, level }: { share: number; level: QuotaLevel }) {
  const pct = Math.round(Math.min(share, 1) * 100);
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={t("потрачено от лимита")}
        className={cn("h-full rounded-full", level === "over" ? "bg-destructive" : level === "warn" ? "bg-warning" : "bg-primary")}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function PercentRow({ title, p, now }: { title: string; p: QuotaPeriod; now: string }) {
  const used = p.used_pct ?? 0;
  const approx = p.source === "estimate" ? "≈" : "";
  return (
    <div className="flex flex-col gap-1 text-xs">
      <div className="font-medium">{title}</div>
      <div>
        {t("использовано {value}", { value: `${approx}${pct(used)}` })}
        {p.left_pct != null ? t(" · осталось {value}", { value: `${approx}${pct(p.left_pct)}` }) : ""}
        {p.source === "estimate" ? <span className="text-muted-foreground">{t(" (оценка)")}</span> : null}
      </div>
      <Bar share={used / 100} level={p.level} />
      {p.resets_at ? <div className="text-muted-foreground">{resetText(p.resets_at, now)}</div> : null}
    </div>
  );
}

function PeriodRow({ title, p, now, limited }: { title: string; p: QuotaPeriod; now: string; limited: boolean }) {
  if (p.used_pct != null) return <PercentRow title={title} p={p} now={now} />;
  const spent: string[] = [];
  const left: string[] = [];
  if (limited) {
    if (p.limit_tokens !== null) {
      spent.push(t("{used} из {limit}", { used: tokens(p.spent_tokens), limit: tokens(p.limit_tokens) }));
      if (p.left_tokens !== null) left.push(tokens(p.left_tokens));
    }
    if (p.limit_usd !== null) {
      spent.push(t("{used} из {limit}", { used: money(p.spent_usd), limit: money(p.limit_usd) }));
      if (p.left_usd !== null) left.push(money(p.left_usd));
    }
  } else {
    spent.push(t("{n} токенов", { n: tokens(p.spent_tokens) }), money(p.spent_usd));
  }
  return (
    <div className="flex flex-col gap-1 text-xs">
      <div className="font-medium">{title}</div>
      {p.since === null ? (
        <div className="text-muted-foreground">{t("окно не начато")}</div>
      ) : (
        <>
          <div>{t("потрачено {value}", { value: spent.join(" · ") })}</div>
          {limited && left.length > 0 ? <div>{t("осталось {value}", { value: left.join(" · ") })}</div> : null}
          {limited && p.share !== null ? <Bar share={p.share} level={p.level} /> : null}
          {p.resets_at ? <div className="text-muted-foreground">{resetText(p.resets_at, now)}</div> : null}
        </>
      )}
    </div>
  );
}

function EngineTile({ e, now }: { e: EngineQuota; now: string }) {
  const limited = e.configured && (e.window.level !== "none" || e.week.level !== "none");
  const level = e.level;
  return (
    <Card
      data-level={level}
      data-engine={e.engine}
      className={cn(
        "gap-2 py-3",
        level === "warn" && "border-warning ring-1 ring-warning",
        level === "over" && "border-destructive ring-2 ring-destructive",
      )}
    >
      <CardContent className="flex flex-col gap-3 px-4">
        <div className="text-sm font-semibold capitalize">{e.engine}</div>
        {level === "warn" ? <div className="text-xs font-medium text-warning">{t("потрачено 80%+")}</div> : null}
        {level === "over" ? <div className="text-xs font-medium text-destructive">{t("лимит исчерпан")}</div> : null}
        {e.hit ? (
          <div className="text-xs font-medium text-destructive">
            {e.hit.until_known
              ? t("отказ по лимиту, до {time}", { time: untilText(e.hit.until, now) })
              : t("отказ по лимиту, примерно до {time}", { time: untilText(e.hit.until, now) })}
          </div>
        ) : null}
        <PeriodRow title={t("Окно {h} ч", { h: e.window_hours })} p={e.window} now={now} limited={limited && hasLimit(e.window)} />
        <PeriodRow title={t("Неделя")} p={e.week} now={now} limited={limited && hasLimit(e.week)} />
        {!limited ? (
          <Link to="/limits" className="w-fit text-xs">
            {t("Задать лимиты")}
          </Link>
        ) : null}
      </CardContent>
    </Card>
  );
}

function QuotaSkeleton() {
  return (
    <div role="status" aria-live="polite" className={TILES_GRID}>
      {Array.from({ length: 3 }, (_, i) => (
        <Skeleton key={i} aria-hidden="true" className="h-40 w-full" />
      ))}
      <span className="sr-only">{t("загрузка…")}</span>
    </div>
  );
}

/** Запас по движкам: плитки «потрачено / осталось / сброс» с предупреждением с 80%. */
export function QuotaTiles() {
  const q = useQuery({ queryKey: qk.quota(), queryFn: getQuota });
  let body;
  if (q.isError) {
    body = <ErrorState error={q.error} title={t("Не удалось загрузить запас движков")} onRetry={() => void q.refetch()} />;
  } else if (!q.data) {
    body = <QuotaSkeleton />;
  } else {
    const { engines, now } = q.data;
    body = (
      <div className={TILES_GRID}>
        {engines.map((e) => (
          <EngineTile key={e.engine} e={e} now={now} />
        ))}
      </div>
    );
  }
  return (
    <section aria-labelledby="dashboard-quota-title" className="flex flex-col gap-3">
      <h2 id="dashboard-quota-title" className="m-0 text-sm font-semibold">
        {t("Запас движков")}
      </h2>
      {body}
    </section>
  );
}
