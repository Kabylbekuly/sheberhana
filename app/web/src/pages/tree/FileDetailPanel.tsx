import { useQuery } from "@tanstack/react-query";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ErrorState, LoadingState, PersonBadge, StatusBadge, TaskRef } from "@/components/app";
import { getProjectTreeFile, qk } from "../../api.ts";
import { taskUrl } from "../dashboard/labels.tsx";
import { useTaskPanelClick } from "../task/panel-navigation.tsx";
import { LARGE_FILE_LINES, formatBytes, formatIsoDate, plural } from "./model.ts";

interface FileDetailPanelProps {
  pid: number;
  path: string;
  onClose: () => void;
}

/** Боковая панель файла: свойства, кто держит сейчас и какие влитые задачи меняли файл. */
export function FileDetailPanel({ pid, path, onClose }: FileDetailPanelProps) {
  const onTaskClick = useTaskPanelClick();
  const q = useQuery({
    queryKey: qk.projectTreeFile(pid, path),
    queryFn: () => getProjectTreeFile(pid, path),
  });

  const data = q.data;
  const isLarge = data?.lines !== null && data?.lines !== undefined && data.lines > LARGE_FILE_LINES;

  return (
    <aside
      aria-label="Сведения о файле"
      data-slot="file-panel"
      onClickCapture={onTaskClick}
      className="min-w-0 lg:sticky lg:top-4"
    >
      <Card className="gap-0 py-3">
        <CardContent className="flex flex-col gap-4 px-4">
          <div className="flex items-start gap-2">
            <h3 className="m-0 min-w-0 flex-1 break-all font-mono text-xs font-semibold text-foreground">{path}</h3>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Закрыть панель файла"
              onClick={onClose}
              className="shrink-0"
            >
              <XIcon className="size-4" />
            </Button>
          </div>

          {q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : !data ? (
            <LoadingState text="Загрузка сведений о файле…" rows={3} />
          ) : (
            <>
              {!data.exists ? (
                <p className="m-0 rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                  Файла нет на основной ветке — показаны сохранённые задачи и история.
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {data.lines !== null ? (
                  <span className={isLarge ? "inline-flex items-center gap-1 font-medium text-warning" : undefined}>
                    {isLarge ? <TriangleAlertIcon aria-hidden="true" className="size-3.5" /> : null}
                    {data.lines} {plural(data.lines, "строка", "строки", "строк")}
                  </span>
                ) : null}
                {data.size !== null ? <span>{formatBytes(data.size)}</span> : null}
                {data.zones.includes("conflict_zone") ? (
                  <Badge variant="outline" className="h-5 border-destructive/60 bg-destructive/10 px-1.5 text-[11px] font-normal text-destructive">
                    Конфликтная
                  </Badge>
                ) : null}
                {data.zones.includes("append_only") ? (
                  <Badge variant="outline" className="h-5 border-info/60 bg-info/10 px-1.5 text-[11px] font-normal text-info">
                    Только дописывать
                  </Badge>
                ) : null}
              </div>

              <section data-section="now" className="flex flex-col gap-2">
                <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Кто держит сейчас</h4>
                {data.now.active.length === 0 && data.now.new.length === 0 ? (
                  <p className="m-0 text-xs text-muted-foreground">Файл свободен — сейчас его никто не держит.</p>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {data.now.active.length > 0 ? (
                      <ul className="m-0 flex list-none flex-col gap-2 p-0" data-list="active">
                        {data.now.active.map((t) => (
                          <li
                            key={t.id}
                            className="flex flex-col gap-1 rounded-md border border-warning/50 bg-warning/10 px-2.5 py-2 text-sm"
                          >
                            <TaskRef id={t.id} title={t.title} to={taskUrl(pid, t.id)} />
                            <div className="flex flex-wrap items-center gap-2">
                              <StatusBadge status={t.status} />
                              {t.owner ? <PersonBadge name={t.owner} live={t.status === "work"} /> : null}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    {data.now.new.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        <span className="text-[11px] text-muted-foreground">Новые задачи (ещё не в работе)</span>
                        <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-list="new">
                          {data.now.new.map((t) => (
                            <li
                              key={t.id}
                              className="flex flex-col gap-1 rounded-md border border-border px-2.5 py-1.5 text-sm opacity-80"
                            >
                              <TaskRef id={t.id} title={t.title} to={taskUrl(pid, t.id)} />
                              <div className="flex flex-wrap items-center gap-2">
                                <StatusBadge status={t.status} />
                                {t.owner ? <PersonBadge name={t.owner} /> : null}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                )}
              </section>

              <section data-section="history" className="flex flex-col gap-2">
                <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Меняли файл ({data.history.length})
                </h4>
                {data.history.length === 0 ? (
                  <p className="m-0 text-xs text-muted-foreground">Влитых задач по этому файлу ещё не было.</p>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0" data-list="history">
                    {data.history.map((t) => (
                      <li key={`${t.id}:${t.merged_at}`} className="flex flex-col gap-1 px-2.5 py-2 text-sm">
                        <TaskRef id={t.id} title={t.title} to={taskUrl(pid, t.id)} />
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span title={t.merged_at}>{formatIsoDate(t.merged_at)}</span>
                          {t.status ? <StatusBadge status={t.status} /> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </CardContent>
      </Card>
    </aside>
  );
}
