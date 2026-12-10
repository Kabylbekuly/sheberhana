import { forwardRef, useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { PauseIcon, PlayIcon } from "lucide-react";
import { isFreeScope, type AutoplayState, type Project, type Task } from "@sheberhana/shared";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { qk } from "../../api.ts";
import { autoplayKeys, getAutoplay, setAutoplay } from "../../api/autoplay.ts";
import { AutoplayUntilDialog, formatUntil } from "./AutoplayUntilDialog.tsx";

export const AUTOPLAY_HINT = t("Проект сам делает задачи из очереди, пока они есть");

export type AutoplayStats = { inWork: number; left: number };

/** В работе — задачи work; осталось — задачи new с указанными файлами (без файлов исполнитель их не берёт). */
export function autoplayStats(tasks: Task[]): AutoplayStats {
  let inWork = 0;
  let left = 0;
  for (const task of tasks) {
    if (task.status === "work") inWork++;
    else if (task.status === "new" && !isFreeScope(task.scope)) left++;
  }
  return { inWork, left };
}

const statusText = (s: AutoplayStats) => t("идёт: {inWork} в работе · осталось {left}", { inWork: s.inWork, left: s.left });

type ToggleVars = { pid: number; name: string; on: boolean; until?: string };

/** PUT /autoplay одного проекта; ответ кладётся в состояние автоплея, в карточку проекта и в список проектов. */
export function useAutoplayToggle({ quiet = false }: { quiet?: boolean } = {}) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ pid, on, until }: ToggleVars) => setAutoplay(pid, on ? (until === undefined ? { enabled: true } : { enabled: true, until }) : { enabled: false }),
    onSuccess: (state, { pid, name }) => {
      client.setQueryData(autoplayKeys.autoplay(pid), state);
      client.setQueryData<Project>(qk.project(pid), (p) => (p ? { ...p, auto_start: state.enabled } : p));
      client.setQueryData<Project[]>(qk.projects(), (list) => list?.map((x) => (x.id === pid ? { ...x, auto_start: state.enabled } : x)));
      void client.invalidateQueries({ queryKey: qk.projects(), exact: true });
      void client.invalidateQueries({ queryKey: qk.project(pid), exact: true });
      if (quiet) return;
      if (!state.enabled) notifyOk(t("Автоплей выключен · {name}", { name }));
      else if (state.until) notifyOk(t("Автоплей включён до {until} · {name}", { until: formatUntil(state.until), name }));
      else notifyOk(t("Автоплей включён · {name}", { name }));
    },
    onError: (e) => notifyError(e, t("Не удалось изменить автоплей")),
  });
}

const MAX_TIMER = 2 ** 31 - 1;

/** Серверное состояние автоплея включённых проектов (срок); по истечении срока обновляет проект и состояние. */
function useAutoplayStates(pids: number[]): Map<number, AutoplayState | undefined> {
  const client = useQueryClient();
  const results = useQueries({
    queries: pids.map((pid) => ({
      queryKey: autoplayKeys.autoplay(pid),
      queryFn: () => getAutoplay(pid),
      refetchInterval: (q: { state: { data?: AutoplayState } }) => {
        const u = q.state.data?.until;
        return u && Date.parse(u) <= Date.now() ? 10_000 : false;
      },
    })),
  });
  const states = new Map(pids.map((pid, i) => [pid, results[i]?.data] as const));
  const key = pids.map((pid) => `${pid}:${states.get(pid)?.until ?? ""}`).join("|");
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const pid of pids) {
      const until = states.get(pid)?.until;
      if (!until) continue;
      const delay = Date.parse(until) - Date.now() + 1000;
      if (delay <= 0) continue;
      timers.push(
        setTimeout(() => {
          void client.invalidateQueries({ queryKey: autoplayKeys.autoplay(pid), exact: true });
          void client.invalidateQueries({ queryKey: qk.project(pid), exact: true });
          void client.invalidateQueries({ queryKey: qk.projects(), exact: true });
        }, Math.min(delay, MAX_TIMER)),
      );
    }
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, client]);
  return states;
}

const withUntil = (status: string, state?: AutoplayState) =>
  state?.enabled && state.until ? `${status} · ${t("до {until}", { until: formatUntil(state.until) })}` : status;

type FabProps = ComponentPropsWithoutRef<"button"> & { on: boolean; pending?: boolean; status?: string };

/** Круглая кнопка ▶/⏸; на широком экране рядом подпись «Автоплей» и статус. */
const Fab = forwardRef<HTMLButtonElement, FabProps>(function Fab({ on, pending, status, className, ...rest }, ref) {
  const Icon = on ? PauseIcon : PlayIcon;
  return (
    <button
      ref={ref}
      type="button"
      title={AUTOPLAY_HINT}
      aria-label={t("Автоплей: {hint}", { hint: AUTOPLAY_HINT.toLowerCase() })}
      data-on={on ? "true" : "false"}
      className={cn(
        "flex h-12 min-w-12 cursor-pointer items-center justify-center gap-2 rounded-full border-0 px-3 shadow-lg outline-none",
        "transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-default disabled:opacity-60 md:px-4",
        on ? "bg-success text-white hover:bg-success/90" : "bg-primary text-primary-foreground hover:bg-primary/90",
        className,
      )}
      {...rest}
    >
      {pending ? <Spinner className="size-5" /> : <Icon aria-hidden="true" className="size-5 shrink-0" fill="currentColor" />}
      <span className="flex flex-col items-start leading-tight max-md:hidden">
        <span className="text-sm font-semibold">{t("Автоплей")}</span>
        {on && status ? <span className="text-[11px] whitespace-nowrap tabular-nums opacity-90">{status}</span> : null}
      </span>
    </button>
  );
});

function Dock({ children, status, error }: { children: ReactNode; status?: string; error?: string | null }) {
  return (
    <div data-autoplay className="pointer-events-none fixed right-4 bottom-4 z-30 flex flex-col items-end gap-1 max-sm:right-3 max-sm:bottom-3">
      {error ? (
        <span role="alert" className="pointer-events-auto rounded-md bg-background px-2 py-1 text-xs text-destructive shadow">
          {error}
        </span>
      ) : null}
      {/* Статус для экранных дикторов и узкого экрана, где подписи у кнопки нет. */}
      <span role="status" aria-live="polite" className={cn("pointer-events-auto rounded-md bg-background/95 px-2 py-0.5 text-[11px] text-muted-foreground shadow tabular-nums md:sr-only", !status && "sr-only")}>
        {status ?? ""}
      </span>
      <div className="pointer-events-auto">{children}</div>
    </div>
  );
}

/** Доска одного проекта: включение открывает форму срока, выключение — сразу. */
export function AutoplayButton({ project, tasks, loading = false, error = false }: { project?: Project; tasks: Task[]; loading?: boolean; error?: boolean }) {
  const toggle = useAutoplayToggle();
  const [asking, setAsking] = useState(false);
  const on = project?.auto_start ?? false;
  const states = useAutoplayStates(project && on ? [project.id] : []);
  const status = on ? withUntil(statusText(autoplayStats(tasks)), project ? states.get(project.id) : undefined) : undefined;
  return (
    <Dock status={status} error={error ? t("Автоплей недоступен") : null}>
      <Fab
        on={on}
        aria-pressed={on}
        pending={toggle.isPending || loading}
        status={status}
        disabled={!project || toggle.isPending}
        onClick={() => {
          if (!project) return;
          if (on) toggle.mutate({ pid: project.id, name: project.name, on: false });
          else setAsking(true);
        }}
      />
      {project ? (
        <AutoplayUntilDialog
          open={asking}
          title={t("Включить автоплей · {name}", { name: project.name })}
          onOpenChange={setAsking}
          onSubmit={async (until) => {
            await toggle.mutateAsync({ pid: project.id, name: project.name, on: true, until });
          }}
        />
      ) : null}
    </Dock>
  );
}

/** Общая доска без выбранного проекта: меню с переключателем на каждый проект и «Включить везде». */
export function AutoplayMenu({ projects, tasks, loading = false, error = false }: { projects: Project[]; tasks: Task[]; loading?: boolean; error?: boolean }) {
  const toggle = useAutoplayToggle();
  const bulk = useAutoplayToggle({ quiet: true });
  const list = projects.filter((p) => !p.archived);
  const stats = new Map(list.map((p) => [p.id, autoplayStats(tasks.filter((task) => task.project_id === p.id))]));
  const running = list.filter((p) => p.auto_start);
  const anyOn = running.length > 0;
  const sum = running.reduce<AutoplayStats>((s, p) => {
    const x = stats.get(p.id)!;
    return { inWork: s.inWork + x.inWork, left: s.left + x.left };
  }, { inWork: 0, left: 0 });
  const status = anyOn ? statusText(sum) : undefined;
  const candidates = list.filter((p) => !p.auto_start && (stats.get(p.id)?.left ?? 0) > 0);
  const pending = toggle.isPending || bulk.isPending;
  const states = useAutoplayStates(running.map((p) => p.id));
  const [asking, setAsking] = useState<Project | "all" | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const ask = (target: Project | "all") => {
    setMenuOpen(false); // форма срока открывается поверх закрытого меню
    setAsking(target);
  };

  /** Тот же срок каждому кандидату; сбой одного не останавливает остальных, но форма остаётся с перечнем неудач. */
  async function enableAll(until: string | undefined) {
    let ok = 0;
    const failed: string[] = [];
    for (const p of candidates) {
      try {
        await bulk.mutateAsync({ pid: p.id, name: p.name, on: true, until });
        ok++;
      } catch {
        failed.push(p.name); // ошибку покажет onError; остальные проекты всё равно включаем
      }
    }
    if (ok > 0) notifyOk(t("Автоплей включён в проектах: {n}", { n: ok }));
    if (failed.length > 0) throw new Error(t("Не удалось включить в проектах: {names}", { names: failed.join(", ") }));
  }

  return (
    <Dock status={status} error={error ? t("Автоплей недоступен: не загрузились проекты") : null}>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild disabled={loading || error}>
          <Fab on={anyOn} pending={pending || loading} status={status} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" className="w-72">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{AUTOPLAY_HINT}</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {list.length === 0 ? (
            <DropdownMenuItem disabled>{t("Проектов нет")}</DropdownMenuItem>
          ) : (
            list.map((p) => {
              const s = stats.get(p.id)!;
              return (
                <DropdownMenuCheckboxItem
                  key={p.id}
                  checked={p.auto_start ?? false}
                  disabled={pending}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(v) => {
                    if (v === true) ask(p);
                    else toggle.mutate({ pid: p.id, name: p.name, on: false });
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                    {s.inWork > 0 ? `${t("{n} в работе", { n: s.inWork })} · ` : ""}
                    {t("осталось {n}", { n: s.left })}
                    {p.auto_start && states.get(p.id)?.until ? ` · ${t("до {until}", { until: formatUntil(states.get(p.id)!.until!) })}` : ""}
                  </span>
                </DropdownMenuCheckboxItem>
              );
            })
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={pending || candidates.length === 0} onSelect={() => ask("all")}>
            {t("Включить везде, где есть задачи")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <AutoplayUntilDialog
        open={asking !== null}
        title={asking === "all" || asking === null ? t("Включить автоплей везде, где есть задачи") : t("Включить автоплей · {name}", { name: asking.name })}
        onOpenChange={(o) => {
          if (!o) setAsking(null);
        }}
        onSubmit={async (until) => {
          if (asking === "all") await enableAll(until);
          else if (asking) await toggle.mutateAsync({ pid: asking.id, name: asking.name, on: true, until });
        }}
      />
    </Dock>
  );
}
