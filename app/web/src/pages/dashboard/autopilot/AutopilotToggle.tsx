import { t } from "@/i18n";
import { useId } from "react";
import { Link } from "react-router";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import type { AutopilotSettings, DashboardProject } from "@sheberhana/shared";
import { InlineError, errorText, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { getAutopilot, qk, updateAutopilot } from "../../../api.ts";

export interface AutopilotToggleProps {
  /** Выбранный проект из `?project=<id>`; если не задан — выпадающий список по всем проектам. */
  project?: number;
  /** Проекты владельца из ответа панели (`dashboard.data.projects`). */
  projects: readonly DashboardProject[];
}

function useToggleAutopilot(pid: number, projectName?: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (enabled: boolean) => updateAutopilot(pid, { enabled }),
    onSuccess: async (saved: AutopilotSettings) => {
      client.setQueryData(qk.autopilot(pid), saved);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.autopilot(pid) }),
        client.invalidateQueries({ queryKey: qk.dashboard() }),
        client.invalidateQueries({ queryKey: ["autopilot", "actions"] }),
      ]);
      const suffix = projectName ? `: ${projectName}` : "";
      notifyOk(saved.enabled ? t("Автопилот включён{suffix}", { suffix }) : t("Автопилот выключен{suffix}", { suffix }));
    },
    onError: (err) => {
      const suffix = projectName ? ` (${projectName})` : "";
      notifyError(err, t("Не удалось переключить автопилот{suffix}", { suffix }));
    },
  });
}

/** Прямой переключатель автопилота для одного проекта (`?project=<id>`). */
function SingleProjectToggle({ pid, projectName }: { pid: number; projectName?: string }) {
  const switchId = useId();
  const settings = useQuery({
    queryKey: qk.autopilot(pid),
    queryFn: async () => getAutopilot(pid),
  });
  const toggle = useToggleAutopilot(pid, projectName);

  if (settings.isPending) {
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {t("Автопилот…")}
      </span>
    );
  }

  if (settings.isError) {
    return (
      <div role="alert" className="flex min-w-0 items-center gap-1.5 text-xs text-destructive">
        <span>{t("Автопилот: ошибка")}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => void settings.refetch()}>
          {t("Повторить")}
        </Button>
      </div>
    );
  }

  const data = settings.data;
  const errMsg = errorText(toggle.error);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="autopilot-single-toggle">
      <label
        htmlFor={switchId}
        title={projectName ? t("Автопилот проекта {name}", { name: projectName }) : t("Автопилот")}
        className="cursor-pointer text-xs font-medium text-foreground select-none"
      >
        {t("Автопилот")}
      </label>
      <Switch
        id={switchId}
        aria-label={t("Автопилот")}
        checked={data.enabled}
        disabled={toggle.isPending}
        onCheckedChange={(checked) => toggle.mutate(checked)}
      />
      {data.disabled_reason ? (
        <Badge
          variant="outline"
          className="border-warning/60 text-warning"
          title={t("Выключен предохранителем: {reason}", { reason: data.disabled_reason })}
        >
          <TriangleAlertIcon className="size-3 shrink-0" aria-hidden="true" />
          {t("предохранитель")}
        </Badge>
      ) : null}
      {errMsg ? (
        <span role="alert" className="min-w-0 break-words text-xs text-destructive">
          {errMsg}
        </span>
      ) : null}
    </div>
  );
}

/** Одна строка проекта во всплывающем списке автопилота. */
function ProjectAutopilotRow({
  project,
  data,
  isPending,
  isError,
  error,
  onRetry,
}: {
  project: DashboardProject;
  data?: AutopilotSettings;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const toggle = useToggleAutopilot(project.id, project.name);

  return (
    <li className="flex w-full min-w-0 flex-col gap-1.5 border-b border-border pb-2 last:border-b-0 last:pb-0">
      <div className="flex w-full min-w-0 items-center justify-between gap-2">
        <Link
          to={`/p/${project.id}/overview?tab=automations`}
          className="min-w-0 flex-1 truncate text-sm text-foreground no-underline hover:underline"
          title={project.name}
        >
          {project.name}
        </Link>
        {isPending ? (
          <span role="status" className="shrink-0 text-xs text-muted-foreground">
            {t("загрузка…")}
          </span>
        ) : isError ? (
          <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2 text-xs" onClick={onRetry}>
            {t("Повторить")}
          </Button>
        ) : data ? (
          <Switch
            aria-label={t("Автопилот: {name}", { name: project.name })}
            checked={data.enabled}
            disabled={toggle.isPending}
            onCheckedChange={(checked) => toggle.mutate(checked)}
          />
        ) : null}
      </div>
      {isError ? (
        <p role="alert" className="m-0 min-w-0 break-words text-xs text-destructive">
          {errorText(error) ?? t("Не удалось загрузить настройки")}
        </p>
      ) : null}
      {data?.disabled_reason ? (
        <p className="m-0 flex min-w-0 items-start gap-1.5 break-words text-xs text-warning">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t("Предохранитель: {reason}", { reason: data.disabled_reason })}</span>
        </p>
      ) : null}
      {toggle.isError ? <InlineError error={toggle.error} /> : null}
    </li>
  );
}

/** Кнопка «Автопилот: вкл в N из M» со всплывающим списком проектов и переключателем у каждого. */
function MultiProjectToggle({ projects }: { projects: readonly DashboardProject[] }) {
  const results = useQueries({
    queries: projects.map((p) => ({
      queryKey: qk.autopilot(p.id),
      queryFn: async () => getAutopilot(p.id),
    })),
  });

  const total = projects.length;
  const allPending = results.length > 0 && results.every((r) => r.isPending);
  const allError = results.length > 0 && results.every((r) => r.isError);
  const enabledCount = results.filter((r) => r.data?.enabled === true).length;

  const label = allPending
    ? t("Автопилот…")
    : allError
      ? t("Автопилот: ошибка")
      : t("Автопилот: вкл в {n} из {total}", { n: enabledCount, total });

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-w-full min-w-0 gap-1.5"
          data-testid="autopilot-multi-toggle"
        >
          {!allPending && !allError ? (
            <span
              aria-hidden="true"
              className={`size-2 shrink-0 rounded-full ${enabledCount > 0 ? "bg-success" : "bg-muted-foreground/50"}`}
            />
          ) : null}
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 max-w-[calc(100vw-2rem)] p-3">
        <div className="mb-2 text-xs font-medium text-muted-foreground">{t("Автопилот по проектам")}</div>
        <ul className="m-0 flex w-full min-w-0 list-none flex-col gap-2 p-0">
          {projects.map((p, i) => {
            const q = results[i];
            return (
              <ProjectAutopilotRow
                key={p.id}
                project={p}
                data={q?.data}
                isPending={q?.isPending ?? true}
                isError={q?.isError ?? false}
                error={q?.error}
                onRetry={() => void q?.refetch()}
              />
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Переключатель автопилота в шапке «Ждёт меня»:
 * при `?project=<id>` управляет этим проектом напрямую, иначе открывает список всех проектов с переключателями.
 */
export function AutopilotToggle({ project, projects }: AutopilotToggleProps) {
  if (project !== undefined) {
    const found = projects.find((p) => p.id === project);
    return <SingleProjectToggle pid={project} projectName={found?.name} />;
  }
  if (projects.length === 0) return null;
  return <MultiProjectToggle projects={projects} />;
}
