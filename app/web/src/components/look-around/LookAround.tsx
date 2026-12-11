import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon, ScanEyeIcon } from "lucide-react";
import type { LookAround, LookSuggestion } from "@sheberhana/shared";
import { actLookAround, dismissLookAround, getLookAround, qk, runLookAround } from "../../api.ts";
import { Button } from "@/components/ui/button";
import { notifyError, notifyOk } from "@/components/app/notify";
import { ago } from "../../format.ts";
import { t } from "@/i18n";

/**
 * «Осмотр» (как бот Look around в Orca): сервис по расписанию смотрит на фабрику и предлагает до трёх дел —
 * заголовок, «почему» с цифрами и одна кнопка. «Не сейчас» скрывает предложение, пока факты те же.
 * Блок сверху «Ждёт меня» (`LookAroundBlock`) и значок в строке состояния (`LookAroundBadge`).
 */

/** Якорь блока на главной: значок ведёт сюда. */
export const LOOK_ANCHOR = "look-around";

/** Раз в минуту; пока идёт проход — каждые 3 секунды. */
export function useLookAround(enabled = true) {
  return useQuery({
    queryKey: qk.lookAround(),
    queryFn: getLookAround,
    enabled,
    refetchInterval: (q) => (q.state.data?.running ? 3_000 : 60_000),
  });
}

function useLookMutations() {
  const client = useQueryClient();
  const put = (data: LookAround) => client.setQueryData(qk.lookAround(), data);
  const run = useMutation({ mutationFn: runLookAround, onSuccess: put, onError: (e) => notifyError(e, t("Не удалось осмотреть")) });
  const act = useMutation({
    mutationFn: actLookAround,
    onSuccess: (r) => {
      put(r.look);
      if (r.ok) notifyOk(t("Сделано"), r.text);
      else notifyError(new Error(r.text), t("Не получилось"));
      // действие меняет доску: обновить «Ждёт меня» и панель
      void client.invalidateQueries({ queryKey: qk.dashboard() });
    },
    onError: (e) => notifyError(e, t("Не получилось")),
  });
  const dismiss = useMutation({ mutationFn: dismissLookAround, onSuccess: put, onError: (e) => notifyError(e) });
  return { run, act, dismiss };
}

function Suggestion({ s, m }: { s: LookSuggestion; m: ReturnType<typeof useLookMutations> }) {
  const busy = m.act.isPending || m.dismiss.isPending;
  const open = s.action.kind === "open";
  return (
    <li data-rule={s.rule} data-status={s.status} className="flex w-full min-w-0 flex-col gap-1.5 border-b border-border px-3 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <p className="m-0 min-w-0 font-medium break-words text-foreground">{s.title}</p>
        {s.project_name ? <span className="text-xs text-muted-foreground">{s.project_name}</span> : null}
      </div>
      <p className="m-0 text-sm break-words text-muted-foreground">{s.why}</p>
      {s.detail && s.detail.length > 0 ? (
        <ul data-detail className="m-0 list-disc pl-5 text-xs break-words text-muted-foreground">
          {s.detail.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      ) : null}
      {s.status === "open" ? (
        <div className="flex flex-wrap items-center gap-2 sm:gap-1.5">
          {open ? (
            <Button asChild size="sm" className="h-auto min-h-11 py-2 text-left whitespace-normal sm:min-h-8 sm:py-1">
              <Link to={s.action.href ?? "/"} className="text-primary-foreground! no-underline">
                {s.ask}
              </Link>
            </Button>
          ) : (
            <Button
              size="sm"
              className="h-auto min-h-11 py-2 text-left whitespace-normal sm:min-h-8 sm:py-1"
              disabled={busy}
              onClick={() => m.act.mutate(s.id)}
            >
              {s.ask}
            </Button>
          )}
          <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => m.dismiss.mutate(s.id)}>
            {t("Не сейчас")}
          </Button>
        </div>
      ) : (
        <p data-result className={`m-0 text-sm break-words ${s.status === "failed" ? "text-destructive" : "text-foreground"}`}>
          {s.status === "failed" ? t("Не получилось: {text}", { text: s.result ?? "" }) : t("Сделано: {text}", { text: s.result ?? "" })}
        </p>
      )}
    </li>
  );
}

/** Блок сверху «Ждёт меня». Нет предложений — одна строка «всё спокойно» с кнопкой. */
export function LookAroundBlock() {
  const q = useLookAround();
  const m = useLookMutations();
  const data = q.data;
  const running = data?.running || m.run.isPending;
  const when = data?.last_run ? t("осмотрено {when}", { when: ago(data.last_run.at) }) : running ? t("осматриваю…") : "";
  const list = data?.suggestions ?? [];
  return (
    <section id={LOOK_ANCHOR} aria-labelledby="look-around-title" data-block="look-around" className="flex w-full min-w-0 scroll-mt-4 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="look-around-title" className="m-0 flex items-center gap-2 text-sm font-semibold">
          <ScanEyeIcon aria-hidden="true" className="size-4" />
          {t("Осмотр")}
        </h2>
        <span className="text-xs text-muted-foreground">{when}</span>
        <Button variant="ghost" size="sm" className="ml-auto min-h-11 sm:min-h-8" disabled={running} onClick={() => m.run.mutate()}>
          <RefreshCwIcon aria-hidden="true" className={running ? "animate-spin" : undefined} />
          {t("Осмотреть сейчас")}
        </Button>
      </div>
      {q.isError ? (
        <p className="m-0 text-sm text-destructive">{t("Не удалось загрузить осмотр: {error}", { error: q.error.message })}</p>
      ) : data?.last_run?.error ? (
        <p className="m-0 text-sm text-destructive">{t("Осмотр не удался: {error}", { error: data.last_run.error })}</p>
      ) : null}
      {list.length > 0 ? (
        <ul className="m-0 w-full min-w-0 list-none rounded-md border border-border p-0">
          {list.map((s) => (
            <Suggestion key={s.id} s={s} m={m} />
          ))}
        </ul>
      ) : data && !running ? (
        <p data-testid="look-calm" className="m-0 text-sm text-muted-foreground">
          {data.hidden > 0 ? t("Всё спокойно; отложено «Не сейчас»: {n}", { n: data.hidden }) : t("Всё спокойно — предложить нечего")}
        </p>
      ) : null}
      {data?.restart_pending ? <p className="m-0 text-xs text-muted-foreground">{t("Служба перезапустится, когда очередь освободится")}</p> : null}
    </section>
  );
}

/** Значок в строке состояния рядом с лимитами: число открытых предложений, ссылка на блок. */
export function LookAroundBadge() {
  const q = useLookAround();
  const n = (q.data?.suggestions ?? []).filter((s) => s.status === "open").length;
  const label = n > 0 ? t("Осмотр: предложений {n}", { n }) : t("Осмотр: всё спокойно");
  if (q.isError) return null;
  return (
    <Link
      to={`/#${LOOK_ANCHOR}`}
      data-slot="look-around-badge"
      aria-label={label}
      title={q.data?.suggestions[0]?.title ?? label}
      className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-xs text-sidebar-foreground! no-underline hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
    >
      <ScanEyeIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-1 items-center gap-1.5 group-data-[collapsible=icon]:hidden">
        <span className="truncate">{t("Осмотр")}</span>
        {n > 0 ? (
          <span className="ml-auto rounded-full bg-primary px-1.5 text-[10px] leading-4 font-semibold text-primary-foreground">{n}</span>
        ) : null}
      </span>
    </Link>
  );
}
