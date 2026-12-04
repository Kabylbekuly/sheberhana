import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PauseIcon, PlayIcon } from "lucide-react";
import { isFreeScope, type Project, type Task } from "@sheberhana/shared";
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
import { updateProject, qk } from "../../api.ts";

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

/** PATCH auto_start одного проекта; ответ кладётся и в карточку проекта, и в список проектов. */
export function useAutoplayToggle({ quiet = false }: { quiet?: boolean } = {}) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ pid, on }: { pid: number; on: boolean }) => updateProject(pid, { auto_start: on }),
    onSuccess: (p) => {
      client.setQueryData(qk.project(p.id), p);
      client.setQueryData<Project[]>(qk.projects(), (list) => list?.map((x) => (x.id === p.id ? p : x)));
      void client.invalidateQueries({ queryKey: qk.projects(), exact: true });
      if (!quiet) notifyOk(p.auto_start ? t("Автоплей включён · {name}", { name: p.name }) : t("Автоплей выключен · {name}", { name: p.name }));
    },
    onError: (e) => notifyError(e, t("Не удалось изменить автоплей")),
  });
}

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

/** Доска одного проекта: нажатие переключает auto_start. */
export function AutoplayButton({ project, tasks, loading = false, error = false }: { project?: Project; tasks: Task[]; loading?: boolean; error?: boolean }) {
  const toggle = useAutoplayToggle();
  const on = project?.auto_start ?? false;
  const status = on ? statusText(autoplayStats(tasks)) : undefined;
  return (
    <Dock status={status} error={error ? t("Автоплей недоступен") : null}>
      <Fab
        on={on}
        aria-pressed={on}
        pending={toggle.isPending || loading}
        status={status}
        disabled={!project || toggle.isPending}
        onClick={() => project && toggle.mutate({ pid: project.id, on: !on })}
      />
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

  async function enableAll() {
    let ok = 0;
    for (const p of candidates) {
      try {
        await bulk.mutateAsync({ pid: p.id, on: true });
        ok++;
      } catch {
        // ошибку покажет onError; остальные проекты всё равно включаем
      }
    }
    if (ok > 0) notifyOk(t("Автоплей включён в проектах: {n}", { n: ok }));
  }

  return (
    <Dock status={status} error={error ? t("Автоплей недоступен: не загрузились проекты") : null}>
      <DropdownMenu>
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
                  onCheckedChange={(v) => toggle.mutate({ pid: p.id, on: v === true })}
                >
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                    {s.inWork > 0 ? `${t("{n} в работе", { n: s.inWork })} · ` : ""}
                    {t("осталось {n}", { n: s.left })}
                  </span>
                </DropdownMenuCheckboxItem>
              );
            })
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={pending || candidates.length === 0} onSelect={() => void enableAll()}>
            {t("Включить везде, где есть задачи")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Dock>
  );
}
