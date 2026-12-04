import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LAUNCH_CONCURRENCY_MAX, LAUNCH_CONCURRENCY_MIN } from "@sheberhana/shared";
import type { Launch, LaunchStatus, LaunchTaskRef } from "@sheberhana/shared";
import { qk } from "../../api.ts";
import { subscribeEvents } from "../../events.ts";
import { money, tokens } from "../../format.ts";
import { ConfirmDialog, ErrorState, PersonBadge, StatusBadge, TaskRef, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  getLaunch,
  getLaunchSettings,
  launchKey,
  launchSettingsKey,
  startLaunch,
  stopLaunch,
  updateLaunchSettings,
} from "./launch-api.ts";
import { t } from "@/i18n";

/** Ключ отметки задачи: проект + ID. */
export const pickKey = (pid: number, id: string) => `${pid}/${id}`;

/** Пока день идёт — перечитывать его так часто, мс (плюс события). */
export const LAUNCH_POLL_MS = 5000;

/** Текущий (или последний) запуск дня: запрос, живое обновление по событиям и опрос, пока день идёт. */
export function useLaunch(enabled: boolean) {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: launchKey(),
    queryFn: getLaunch,
    enabled,
    refetchInterval: (query) => (query.state.data?.launch?.status === "running" ? LAUNCH_POLL_MS : false),
  });
  useEffect(() => {
    if (!enabled) return;
    return subscribeEvents((e) => {
      if (e.type === "task.changed" || e.type === "runner.state" || e.type === "run.finished") {
        void client.invalidateQueries({ queryKey: launchKey(), exact: true });
      }
    });
  }, [client, enabled]);
  return q;
}

/** Задачи идущего дня — ключи `pickKey`. */
export function launchTaskKeys(launch: Launch | null | undefined): Set<string> {
  if (!launch || launch.status !== "running") return new Set();
  return new Set(launch.tasks.map((t) => pickKey(t.project_id, t.task_id)));
}

/** Флажок у задачи «Можно брать». */
export function PickBox({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return <Checkbox aria-label={label} checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />;
}

/** Метка «в запуске» у задачи идущего дня. */
export function InLaunchBadge() {
  return (
    <Badge variant="outline" className="border-info/50 px-1.5 font-normal text-info">
      {t("в запуске")}
    </Badge>
  );
}

/** Панель над «Можно брать»: выбрать все / снять, счётчик, число исполнителей и «Запустить день». */
export function LaunchControls({
  ready,
  picked,
  setPicked,
  running,
}: {
  /** Все задачи «Можно брать», по порядку. */
  ready: LaunchTaskRef[];
  picked: Set<string>;
  setPicked: (next: Set<string>) => void;
  running: boolean;
}) {
  const client = useQueryClient();
  const settings = useQuery({ queryKey: launchSettingsKey(), queryFn: getLaunchSettings });
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? (settings.data ? String(settings.data.concurrency) : "");
  const num = Number(value);
  const valid = value !== "" && Number.isInteger(num) && num >= LAUNCH_CONCURRENCY_MIN && num <= LAUNCH_CONCURRENCY_MAX;

  const save = useMutation({
    mutationFn: (concurrency: number) => updateLaunchSettings({ concurrency }),
    onSuccess: (data) => {
      client.setQueryData(launchSettingsKey(), data);
    },
    onError: (err) => notifyError(err, t("Не удалось сохранить число исполнителей")),
  });

  const chosen = ready.filter((ref) => picked.has(pickKey(ref.project_id, ref.task_id)));

  const start = useMutation({
    mutationFn: () => startLaunch({ tasks: chosen, concurrency: num }),
    onSuccess: (launch) => {
      client.setQueryData(launchKey(), { launch });
      setPicked(new Set());
      notifyOk(
        t("День запущен"),
        t("Задач: {n}, одновременно исполнителей: {concurrency}", { n: chosen.length, concurrency: launch.concurrency }),
      );
      void client.invalidateQueries({ queryKey: qk.allDays() });
    },
    onError: (err) => notifyError(err, t("Не удалось запустить день")),
  });

  const onConcurrency = (next: string) => {
    setDraft(next);
    const n = Number(next);
    if (next === "" || !Number.isInteger(n) || n < LAUNCH_CONCURRENCY_MIN || n > LAUNCH_CONCURRENCY_MAX) return;
    if (settings.data && n === settings.data.concurrency) return;
    save.mutate(n);
  };

  const allPicked = ready.length > 0 && chosen.length === ready.length;

  return (
    <div role="group" aria-label={t("Запуск дня")} className="flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={running || ready.length === 0 || allPicked}
          onClick={() => setPicked(new Set(ready.map((ref) => pickKey(ref.project_id, ref.task_id))))}
        >
          {t("Выбрать все")}
        </Button>
        <Button variant="outline" size="sm" disabled={running || chosen.length === 0} onClick={() => setPicked(new Set())}>
          {t("Снять")}
        </Button>
        <span className="text-sm text-muted-foreground" aria-live="polite">
          {t("Отмечено: {n}", { n: chosen.length })}
        </span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("Одновременно исполнителей")}
          <Input
            type="number"
            min={LAUNCH_CONCURRENCY_MIN}
            max={LAUNCH_CONCURRENCY_MAX}
            step={1}
            className="w-24"
            value={value}
            aria-invalid={value !== "" && !valid ? true : undefined}
            disabled={settings.isPending}
            onChange={(e) => onConcurrency(e.target.value)}
          />
        </label>
        <Button
          disabled={running || chosen.length === 0 || !valid || start.isPending}
          aria-busy={start.isPending || undefined}
          onClick={() => start.mutate()}
        >
          {t("Запустить день")}
        </Button>
        {running ? <span className="text-sm text-muted-foreground">{t("День уже идёт")}</span> : null}
      </div>
      {settings.error ? (
        <span className="text-xs text-destructive">{t("Настройки не загрузились: {error}", { error: settings.error.message })}</span>
      ) : null}
    </div>
  );
}

const STATUS_TEXT: Record<LaunchStatus, string> = {
  running: t("идёт"),
  finished: t("закончен"),
  stopped: t("остановлен"),
};

function Num({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold">{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** «2026-11-25 10:03:00» → «10:03», для другого дня — «24.11 10:03». */
function when(time: string, today: string): string {
  const hm = time.slice(11, 16);
  return time.slice(0, 10) === today ? hm : `${time.slice(8, 10)}.${time.slice(5, 7)} ${hm}`;
}

/** Блок «Ход дня»: статус, числа, живые исполнители, задачи дня, остановка. */
export function LaunchProgressSection({
  launch,
  today,
  projectNames,
}: {
  launch: Launch;
  today: string;
  projectNames: Map<number, string>;
}) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const stop = useMutation({
    mutationFn: stopLaunch,
    onSuccess: (data) => {
      client.setQueryData(launchKey(), { launch: data });
      setConfirm(false);
      notifyOk(t("День остановлен"));
    },
  });

  const p = launch.progress;
  const names = new Map(projectNames);
  for (const task of launch.tasks) names.set(task.project_id, task.project_name);
  const runners = launch.runners.filter((r) => r.alive);
  const running = launch.status === "running";
  const titles = new Map(launch.tasks.map((task) => [pickKey(task.project_id, task.task_id), task.title]));

  return (
    <section aria-label={t("Ход дня")} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-base font-semibold">{t("Ход дня")}</h3>
        <Badge variant={running ? "default" : "outline"} data-launch-status={launch.status}>
          {STATUS_TEXT[launch.status]}
        </Badge>
        <span className="text-sm text-muted-foreground">
          {t("начат в {time}", { time: when(launch.started, today) })}
          {launch.finished ? t(" · закончен в {time}", { time: when(launch.finished, today) }) : null}
          {t(" · одновременно {n}", { n: launch.concurrency })}
        </span>
        {running ? (
          <Button variant="destructive" size="sm" className="ml-auto" onClick={() => setConfirm(true)}>
            {t("Остановить день")}
          </Button>
        ) : null}
      </div>
      {!running && launch.reason ? (
        <p className="m-0 text-sm">
          <span className="text-muted-foreground">{t("Причина: ")}</span>
          {launch.reason}
        </p>
      ) : null}
      <div role="group" aria-label={t("Числа дня")} className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Num label={t("Отмечено")} value={p.picked} hint={t("+ зависимых: {n}", { n: p.dependent })} />
        <Num label={t("В работе")} value={p.work} />
        <Num label={t("Готово")} value={p.done} />
        <Num label={t("Вернулось")} value={p.returned} />
        <Num label={t("На паузе")} value={p.held} />
        <Num label={t("Ждут")} value={p.waiting} />
        <Num label={t("Потрачено")} value={money(p.cost_usd)} hint={t("{tokens} токенов", { tokens: tokens(p.tokens) })} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div role="group" aria-label={t("Исполнители")} className="flex flex-col gap-1">
          <h4 className="m-0 text-sm font-semibold">
            {t("Исполнители")}<span className="font-normal text-muted-foreground"> · {runners.length}</span>
          </h4>
          {runners.length ? (
            <ul className="m-0 list-none p-0">
              {runners.map((r) => (
                <li key={`${r.project_id}/${r.name}`} className="flex flex-wrap items-center gap-2 py-1">
                  <span className="text-xs text-muted-foreground">{names.get(r.project_id) ?? t("проект {pid}", { pid: r.project_id })}</span>
                  <PersonBadge name={r.name} live />
                  {r.task_id ? (
                    <TaskRef
                      id={r.task_id}
                      title={titles.get(pickKey(r.project_id, r.task_id))}
                      to={`/p/${r.project_id}/tasks/${r.task_id}`}
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">{r.idle ? t("без задачи") : t("запускается")}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-sm text-muted-foreground">{t("Сейчас никто не работает")}</p>
          )}
        </div>
        <div role="group" aria-label={t("Задачи дня")} className="flex flex-col gap-1">
          <h4 className="m-0 text-sm font-semibold">
            {t("Задачи дня")}<span className="font-normal text-muted-foreground"> · {launch.tasks.length}</span>
          </h4>
          <ul className="m-0 list-none p-0">
            {launch.tasks.map((task) => (
              <li key={pickKey(task.project_id, task.task_id)} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1">
                <span className="text-xs text-muted-foreground">{task.project_name}</span>
                <TaskRef id={task.task_id} title={task.title} to={`/p/${task.project_id}/tasks/${task.task_id}`} />
                <StatusBadge status={task.status} />
                {task.origin === "dependent" ? <span className="text-xs text-muted-foreground">{t("зависимая")}</span> : null}
                {task.merged ? <span className="text-xs text-muted-foreground">{t("влита")}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <ConfirmDialog
        open={confirm}
        title={t("Остановить день?")}
        text={t("Исполнители дня остановятся, задачи из работы вернутся в «Новые». Готовые задачи останутся готовыми.")}
        confirmLabel={t("Остановить")}
        danger
        busy={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate()}
        onClose={() => {
          setConfirm(false);
          stop.reset();
        }}
      />
    </section>
  );
}

/** Ошибка загрузки дня — коротко, не мешая остальной странице. */
export function LaunchError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return <ErrorState error={error} title={t("Не удалось загрузить запуск дня")}onRetry={onRetry} />;
}
