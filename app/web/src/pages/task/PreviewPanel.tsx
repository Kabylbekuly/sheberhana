import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, PlayIcon, SquareIcon } from "lucide-react";
import type { Attachment, Preview } from "@sheberhana/shared";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ApiError, getPreview, listTaskFiles, qk, startPreview, stopPreview } from "../../api.ts";

/** Раз в сколько опрашиваем предпросмотр, пока вкладка открыта: опрос держит сервер живым. */
export const PREVIEW_POLL_MS = 20_000;

const STATUS_LABEL: Record<Preview["status"], string> = {
  starting: "запускается",
  ready: "готов",
  failed: "ошибка",
};

export interface ShotPair {
  key: string;
  /** Подпись: страница снимка. */
  page: string;
  before?: Attachment;
  after?: Attachment;
}

const SHOT = /^снимок-(\d+)-(.+)-(до|после)\.png$/;

/** Снимки до/после из вложений задачи, собранные в пары по номеру страницы. */
export function shotPairs(files: Attachment[]): ShotPair[] {
  const map = new Map<string, ShotPair>();
  for (const f of files) {
    const m = SHOT.exec(f.name);
    if (!m) continue;
    const key = `${m[1]}-${m[2]}`;
    const pair = map.get(key) ?? { key, page: m[2] === "root" ? "/" : "/" + m[2].replace(/-/g, "/") };
    if (m[3] === "до") pair.before = f;
    else pair.after = f;
    map.set(key, pair);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Вкладка «Предпросмотр»: dev-сервер ветки задачи и снимки до/после. */
export function PreviewPanel({ pid, taskId }: { pid: number; taskId: string }) {
  return (
    <div className="flex flex-col gap-6">
      <PreviewServer pid={pid} taskId={taskId} />
      <Shots pid={pid} taskId={taskId} />
    </div>
  );
}

function PreviewServer({ pid, taskId }: { pid: number; taskId: string }) {
  const client = useQueryClient();
  const key = qk.preview(pid, taskId);
  const state = useQuery({
    queryKey: key,
    queryFn: async (): Promise<Preview | null> => {
      try {
        return await getPreview(pid, taskId);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
    refetchInterval: PREVIEW_POLL_MS,
  });
  const start = useMutation({
    mutationFn: () => startPreview(pid, taskId),
    onSuccess: (p) => client.setQueryData(key, p),
  });
  const stop = useMutation({
    mutationFn: () => stopPreview(pid, taskId),
    onSuccess: () => client.setQueryData(key, null),
  });

  if (state.isPending) return <LoadingState text="Проверяем предпросмотр…" rows={1} />;
  if (state.isError && state.data === undefined) {
    return <ErrorState error={state.error} title="Не удалось получить предпросмотр:" onRetry={() => void state.refetch()} />;
  }
  const p = state.data ?? null;

  return (
    <section aria-label="Сервер предпросмотра" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {p ? (
          <>
            <Badge variant={p.status === "failed" ? "destructive" : "secondary"}>
              <span role="status">{STATUS_LABEL[p.status]}</span>
            </Badge>
            {p.status === "ready" ? (
              <Button asChild variant="outline" size="sm" className="text-foreground! no-underline">
                <a href={p.url} target="_blank" rel="noreferrer">
                  <ExternalLinkIcon aria-hidden="true" />
                  Открыть
                </a>
              </Button>
            ) : null}
            <Button variant="outline" size="sm" disabled={stop.isPending} onClick={() => stop.mutate()}>
              <SquareIcon aria-hidden="true" />
              Остановить
            </Button>
          </>
        ) : (
          <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            <PlayIcon aria-hidden="true" />
            {start.isPending ? "Запускаем…" : "Запустить"}
          </Button>
        )}
        {p?.status === "failed" ? (
          <Button variant="outline" size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            Запустить снова
          </Button>
        ) : null}
      </div>
      {start.isError ? <InlineError error={start.error} title="Не удалось запустить:" /> : null}
      {stop.isError ? <InlineError error={stop.error} title="Не удалось остановить:" /> : null}
      {!p ? (
        <p className="m-0 text-ui text-muted-foreground">
          Сервер не запущен. «Запустить» поднимет сайт ветки задачи; пока вкладка открыта, он не погаснет.
        </p>
      ) : null}
      {p?.status === "failed" ? (
        <div className="flex flex-col gap-2">
          {p.error ? <p className="m-0 text-ui text-destructive">{p.error}</p> : null}
          <pre
            aria-label="Вывод сервера"
            className="m-0 max-h-64 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap"
          >
            {p.log.length > 0 ? p.log.join("\n") : "вывода нет"}
          </pre>
        </div>
      ) : null}
      {p && p.status !== "failed" ? (
        <iframe
          title="Предпросмотр задачи"
          src={p.url}
          className="h-[32rem] w-full rounded-md border bg-background"
        />
      ) : null}
    </section>
  );
}

function Shots({ pid, taskId }: { pid: number; taskId: string }) {
  const files = useQuery({ queryKey: qk.taskFiles(pid, taskId), queryFn: () => listTaskFiles(pid, taskId) });
  const [open, setOpen] = useState<Attachment | null>(null);

  if (files.isPending) return <LoadingState text="Загружаем снимки…" rows={1} />;
  if (files.isError) {
    return <ErrorState error={files.error} title="Не удалось загрузить снимки:" onRetry={() => void files.refetch()} />;
  }
  const pairs = shotPairs(files.data);

  return (
    <section aria-label="Снимки до и после" className="flex flex-col gap-3">
      <h3 className="m-0 text-ui font-medium">Снимки до и после</h3>
      {pairs.length === 0 ? (
        <EmptyState title="Снимков пока нет." description="Они появляются после закрытия задачи сайта." />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-4 p-0">
          {pairs.map((pr) => (
            <li key={pr.key} className="flex flex-col gap-1" aria-label={`Страница ${pr.page}`}>
              <code className="font-mono text-xs text-muted-foreground">{pr.page}</code>
              <div className="grid gap-3 sm:grid-cols-2">
                {([["До", pr.before], ["После", pr.after]] as const).map(([label, f]) =>
                  f ? (
                    <button
                      key={label}
                      type="button"
                      aria-label={`${label}: ${pr.page} — во весь экран`}
                      onClick={() => setOpen(f)}
                      className="flex flex-col gap-1 rounded-md border p-1 text-left focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="text-xs text-muted-foreground">{label}</span>
                      <img src={f.url} alt={`${label}: ${pr.page}`} className="w-full rounded-sm" loading="lazy" />
                    </button>
                  ) : (
                    <p key={label} className="m-0 rounded-md border p-3 text-xs text-muted-foreground">
                      {label}: снимка нет
                    </p>
                  ),
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={open !== null} onOpenChange={(v) => !v && setOpen(null)}>
        <DialogContent className="max-h-[95vh] max-w-[95vw] overflow-auto sm:max-w-[95vw]">
          <DialogTitle>Снимок</DialogTitle>
          <DialogDescription>{open?.name}</DialogDescription>
          {open ? <img src={open.url} alt={open.name} className="w-full" /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
