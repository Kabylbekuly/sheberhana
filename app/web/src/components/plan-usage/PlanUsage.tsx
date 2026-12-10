import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, GaugeIcon, RefreshCwIcon } from "lucide-react";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import type { PlanProvider, PlanUsage, PlanWindow } from "@sheberhana/shared";
import { getPlanUsage, qk, refreshPlanUsage } from "../../api.ts";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { ago, parseTime } from "../../format.ts";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

/**
 * Лимиты подписок провайдеров (GET /api/plan-usage), как в строке состояния Orca: кнопка с полосками внизу меню,
 * по клику — сводка по провайдерам с переключателями «Использовано/Осталось» и «Подробно/Компактно» (запоминаются
 * в браузере), кнопкой «Обновить» и ссылкой на «Расход». Тот же список — сверху страницы «Расход».
 */

export type PlanShow = "used" | "left";
export type PlanView = "detail" | "compact";

const SHOW_KEY = "sheberhana.planUsage.show";
const VIEW_KEY = "sheberhana.planUsage.view";

function load<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // без хранилища выбор живёт до перезагрузки
  }
}

/** Выбор «Использовано/Осталось» и «Подробно/Компактно», запомненный в браузере. */
export function usePlanPrefs() {
  const [show, setShowState] = useState<PlanShow>(() => load(SHOW_KEY, ["used", "left"] as const, "used"));
  const [view, setViewState] = useState<PlanView>(() => load(VIEW_KEY, ["detail", "compact"] as const, "compact"));
  return {
    show,
    view,
    setShow: (v: PlanShow) => {
      setShowState(v);
      save(SHOW_KEY, v);
    },
    setView: (v: PlanView) => {
      setViewState(v);
      save(VIEW_KEY, v);
    },
  };
}

/** Сводка: раз в минуту, а пока сервис обновляет её в фоне — каждые 5 секунд. */
export function usePlanUsage(enabled = true) {
  return useQuery({
    queryKey: qk.planUsage(),
    queryFn: getPlanUsage,
    enabled,
    refetchInterval: (q) => (q.state.data?.refreshing ? 5_000 : 60_000),
  });
}

export function useRefreshPlanUsage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: refreshPlanUsage,
    onSuccess: (data) => client.setQueryData(qk.planUsage(), data),
  });
}

const ENGINE_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", qwen: "Qwen", antigravity: "Antigravity" };
export const planEngineLabel = (e: string): string => ENGINE_LABEL[e] ?? e;

/** Аккаунт строки: нет account_id в старом ответе — default. */
export const planAccountId = (p: PlanProvider): string => p.account_id ?? DEFAULT_ACCOUNT_ID;

/** Ключ строки: движок/аккаунт — несколько аккаунтов одного движка не сталкиваются. */
export const planRowKey = (p: PlanProvider): string => `${p.engine}/${planAccountId(p)}`;

/** Метку аккаунта показываем у не-default аккаунта и у всех строк движка, если их несколько. */
function accountTag(p: PlanProvider, providers: readonly PlanProvider[]): string | null {
  const id = planAccountId(p);
  if (id === DEFAULT_ACCOUNT_ID && providers.filter((x) => x.engine === p.engine).length < 2) return null;
  return p.account_label ?? id;
}

/** Полное имя для подписей и доступности: «Claude · work». */
function fullName(p: PlanProvider, providers: readonly PlanProvider[]): string {
  const tag = accountTag(p, providers);
  const name = planEngineLabel(p.engine);
  return tag ? t("{name} · {account}", { name, account: tag }) : name;
}

/** Подпись окна: «5 часов», «Неделя», «Неделя · Fable». */
export function windowLabel(w: PlanWindow): string {
  // движок отказал запуску по лимиту (qwen процента не отдаёт — так видно, что кредиты кончились)
  if (w.id === "limit_hit") return t("Лимит исчерпан");
  // запуск отказал или сводка видит, что вход в подписку слетел: до входа владельца движок не берёт задачи
  if (w.id === "auth_lost") return t("Вход слетел");
  const base =
    w.minutes === 300
      ? t("5 часов")
      : w.minutes === 10080
        ? t("Неделя")
        : w.minutes
          ? t("{n} мин", { n: w.minutes })
          : t("Окно");
  return w.model ? `${base} · ${w.model}` : base;
}

/** «через 2 ч 05 мин», «через 3 дн 4 ч», «через 12 мин»; прошло — «сейчас». */
export function untilText(at: string, now: Date = new Date()): string {
  const ms = parseTime(at).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return at;
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return t("сейчас");
  if (min < 60) return t("через {m} мин", { m: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("через {h} ч {m} мин", { h, m: String(min % 60).padStart(2, "0") });
  return t("через {d} дн {h} ч", { d: Math.floor(h / 24), h: h % 24 });
}

/** Показываемый процент: использовано или осталось. */
export function shownPct(used: number, show: PlanShow): number {
  const u = Math.min(100, Math.max(0, used));
  return Math.round(show === "used" ? u : 100 - u);
}

/** Цвет полоски по использованию: до 80% — обычный, до порога — предупреждение, от порога — красный. */
function barTone(used: number, threshold: number): string {
  if (used >= threshold) return "bg-destructive";
  if (used >= 80) return "bg-warning";
  return "bg-primary";
}

function Bar({ used, show, threshold, label, className }: { used: number; show: PlanShow; threshold: number; label: string; className?: string }) {
  const width = shownPct(used, show);
  return (
    <div className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={width}
        aria-label={label}
        className={cn("h-full rounded-full", barTone(used, threshold))}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

function pctText(used: number, show: PlanShow): string {
  return show === "used" ? t("{n}% использовано", { n: shownPct(used, show) }) : t("{n}% осталось", { n: shownPct(used, show) });
}

/** Строка провайдера: имя, главный процент с полоской; подробно — каждое окно со сбросом; нет данных — причина. */
export function PlanProviderRow({
  p,
  show,
  view,
  threshold,
  now,
  providers = [p],
}: {
  p: PlanProvider;
  /** Все строки сводки: по ним решается, нужна ли метка аккаунта. */
  providers?: readonly PlanProvider[];
  show: PlanShow;
  view: PlanView;
  threshold: number;
  now?: Date;
}) {
  const name = fullName(p, providers);
  const tag = accountTag(p, providers);
  const main = p.windows.reduce<PlanWindow | null>((a, w) => (a === null || w.used_pct > a.used_pct ? w : a), null);
  return (
    <li data-engine={p.engine} data-account={planAccountId(p)} data-status={p.status} className="flex flex-col gap-1 py-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">
          {planEngineLabel(p.engine)}
          {tag ? (
            <span className="ml-1 text-xs font-normal text-muted-foreground" title={t("Аккаунт: {account}", { account: planAccountId(p) })}>
              {tag}
            </span>
          ) : null}
          {p.plan ? <span className="ml-1 text-xs font-normal text-muted-foreground">{p.plan}</span> : null}
        </span>
        {main ? (
          <span className="text-xs tabular-nums text-muted-foreground">{pctText(main.used_pct, show)}</span>
        ) : (
          <span className="text-xs text-muted-foreground">{t("нет данных")}</span>
        )}
      </div>
      {main && view === "compact" ? (
        <>
          <Bar used={main.used_pct} show={show} threshold={threshold} label={t("{name}: {what}", { name, what: pctText(main.used_pct, show) })} />
          {main.resets_at ? (
            <span className="text-xs text-muted-foreground">
              {windowLabel(main)} · {t("сброс {when}", { when: untilText(main.resets_at, now) })}
            </span>
          ) : null}
        </>
      ) : null}
      {view === "detail"
        ? p.windows.map((w) => (
            <div key={w.id} data-window={w.id} className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span>{windowLabel(w)}</span>
                <span className="tabular-nums text-muted-foreground">
                  {shownPct(w.used_pct, show)}%
                  {w.resets_at ? ` · ${t("сброс {when}", { when: untilText(w.resets_at, now) })}` : ""}
                </span>
              </div>
              <Bar used={w.used_pct} show={show} threshold={threshold} label={`${name} · ${windowLabel(w)}`} />
            </div>
          ))
        : null}
      {p.reason && (p.windows.length === 0 || view === "detail") ? (
        <span className="text-xs text-muted-foreground">{p.reason}</span>
      ) : null}
      {view === "detail" && p.as_of ? (
        <span className="text-xs text-muted-foreground">{t("данные {when}", { when: ago(p.as_of, now) })}</span>
      ) : null}
    </li>
  );
}

/** Переключатели и список провайдеров. */
export function PlanUsageList({ data, now }: { data: PlanUsage; now?: Date }) {
  const prefs = usePlanPrefs();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-label={t("Вид")}
          value={prefs.view}
          onValueChange={(v) => {
            if (v) prefs.setView(v as PlanView);
          }}
        >
          <ToggleGroupItem value="detail">{t("Подробно")}</ToggleGroupItem>
          <ToggleGroupItem value="compact">{t("Компактно")}</ToggleGroupItem>
        </ToggleGroup>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-label={t("Показывать")}
          value={prefs.show}
          onValueChange={(v) => {
            if (v) prefs.setShow(v as PlanShow);
          }}
        >
          <ToggleGroupItem value="used">{t("Использовано")}</ToggleGroupItem>
          <ToggleGroupItem value="left">{t("Осталось")}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {data.providers.map((p) => (
          <PlanProviderRow key={planRowKey(p)} p={p} providers={data.providers} show={prefs.show} view={prefs.view} threshold={data.threshold_pct} {...(now ? { now } : {})} />
        ))}
      </ul>
    </div>
  );
}

/** Кнопка «Обновить лимиты». */
export function PlanRefreshButton({ className }: { className?: string }) {
  const refresh = useRefreshPlanUsage();
  const q = usePlanUsage();
  const busy = refresh.isPending || q.data?.refreshing === true;
  return (
    <button
      type="button"
      aria-label={t("Обновить лимиты")}
      title={t("Обновить лимиты")}
      disabled={refresh.isPending}
      aria-busy={busy || undefined}
      onClick={() => refresh.mutate()}
      className={cn(
        "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default",
        className,
      )}
    >
      <RefreshCwIcon aria-hidden="true" className={cn("size-3.5", busy && "animate-spin motion-reduce:animate-none")} />
    </button>
  );
}

/**
 * Полоски провайдеров на кнопке: самый загруженный процент каждого. Движок без процента — серая подпись с «—», с ошибкой
 * (например, слетел вход qwen) — красная с «!»; причина во всплывающей подсказке.
 */
function MiniBars({ data }: { data: PlanUsage }) {
  if (data.providers.length === 0) return <span className="truncate text-muted-foreground">{t("нет данных")}</span>;
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
      {data.providers.map((p) => {
        const full = fullName(p, data.providers);
        const tag = accountTag(p, data.providers);
        const short = tag ? `${planEngineLabel(p.engine).slice(0, 2)}·${tag.slice(0, 6)}` : planEngineLabel(p.engine).slice(0, 2);
        return p.max_pct === null ? (
          <span
            key={planRowKey(p)}
            className={cn("flex min-w-0 items-center gap-1", p.status === "error" ? "text-destructive" : "text-sidebar-foreground/40")}
            data-engine={p.engine}
            data-status={p.status}
            title={`${full}: ${p.reason ?? t("нет данных")}`}
          >
            <span className="text-[11px]">{short}</span>
            <span className="text-[11px]">{p.status === "error" ? "!" : "—"}</span>
          </span>
        ) : (
          <span key={planRowKey(p)} className="flex min-w-0 items-center gap-1" data-engine={p.engine} data-account={planAccountId(p)} title={full}>
            <span className="text-[11px] text-sidebar-foreground/70">{short}</span>
            <span className="h-1.5 w-8 overflow-hidden rounded-full bg-sidebar-accent">
              <span
                className={cn("block h-full rounded-full", barTone(p.max_pct, data.threshold_pct))}
                style={{ width: `${Math.min(100, Math.round(p.max_pct))}%` }}
              />
            </span>
            <span className="text-[11px] tabular-nums text-sidebar-foreground/70">{Math.round(p.max_pct)}%</span>
          </span>
        );
      })}
    </span>
  );
}

/** Компактная кнопка внизу меню: полоски провайдеров; по клику — сводка. */
export function PlanUsageButton() {
  const q = usePlanUsage();
  const [open, setOpen] = useState(false);
  const data = q.data;
  const summary = data
    ? data.providers
        .map((p) => `${fullName(p, data.providers)} ${p.max_pct !== null ? `${Math.round(p.max_pct)}%` : p.status === "error" ? t("ошибка") : t("нет данных")}`)
        .join(", ") || t("нет данных")
    : t("загрузка…");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="plan-usage-button"
          aria-label={t("Лимиты подписок: {summary}", { summary })}
          title={t("Лимиты подписок: {summary}", { summary })}
          className="flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md bg-transparent px-2 py-1 text-left text-xs text-sidebar-foreground hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
        >
          <GaugeIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="flex min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
            {data ? <MiniBars data={data} /> : <span className="text-muted-foreground">{t("Лимиты")}</span>}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-80 p-3">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="font-semibold">{t("Использование")}</span>
              <span className="truncate text-xs text-muted-foreground">{t("все агенты")}</span>
            </div>
            <PlanRefreshButton />
          </div>
          {q.error ? <p className="m-0 text-xs text-destructive">{t("Не удалось загрузить лимиты: {error}", { error: q.error.message })}</p> : null}
          {data ? <PlanUsageList data={data} /> : q.isPending ? <p className="m-0 text-xs text-muted-foreground">{t("загрузка…")}</p> : null}
          {data?.fetched_at ? (
            <span className="text-xs text-muted-foreground">{t("обновлено {when}", { when: ago(data.fetched_at) })}</span>
          ) : null}
          <Link
            to="/usage"
            onClick={() => setOpen(false)}
            className="-mx-1 flex items-center justify-between rounded-md px-1 py-1 text-sm text-foreground no-underline hover:bg-accent"
          >
            {t("Расход и история")}
            <ChevronRightIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
