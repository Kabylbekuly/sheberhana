import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, PlayIcon, SquareIcon } from "lucide-react";
import type { Attachment, Preview } from "@sheberhana/shared";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { ApiError, getPreview, listTaskFiles, qk, startPreview, stopPreview } from "../../api.ts";

/** Раз в сколько опрашиваем предпросмотр, пока вкладка открыта: опрос держит сервер живым. */
export const PREVIEW_POLL_MS = 20_000;

function statusLabel(status: Preview["status"]): string {
  switch (status) {
    case "starting":
      return t("запускается");
    case "ready":
      return t("готов");
    case "failed":
      return t("ошибка");
  }
}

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

  if (state.isPending) return <LoadingState text={t("Проверяем предпросмотр…")} rows={1} />;
  if (state.isError && state.data === undefined) {
    return <ErrorState error={state.error} title={t("Не удалось получить предпросмотр:")} onRetry={() => void state.refetch()} />;
  }
  const p = state.data ?? null;

  return (
    <section aria-label={t("Сервер предпросмотра")} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {p ? (
          <>
            <Badge variant={p.status === "failed" ? "destructive" : "secondary"}>
              <span role="status">{statusLabel(p.status)}</span>
            </Badge>
            {p.status === "ready" ? (
              <Button asChild variant="outline" size="sm" className="text-foreground! no-underline">
                <a href={p.url} target="_blank" rel="noreferrer">
                  <ExternalLinkIcon aria-hidden="true" />
                  {t("Открыть")}
                </a>
              </Button>
            ) : null}
            <Button variant="outline" size="sm" disabled={stop.isPending} onClick={() => stop.mutate()}>
              <SquareIcon aria-hidden="true" />
              {t("Остановить")}
            </Button>
          </>
        ) : (
          <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            <PlayIcon aria-hidden="true" />
            {start.isPending ? t("Запускаем…") : t("Запустить")}
          </Button>
        )}
        {p?.status === "failed" ? (
          <Button variant="outline" size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
            {t("Запустить снова")}
          </Button>
        ) : null}
      </div>
      {start.isError ? <InlineError error={start.error} title={t("Не удалось запустить:")} /> : null}
      {stop.isError ? <InlineError error={stop.error} title={t("Не удалось остановить:")} /> : null}
      {!p ? (
        <p className="m-0 text-ui text-muted-foreground">
          {t("Сервер не запущен. «Запустить» поднимет сайт ветки задачи; пока вкладка открыта, он не погаснет.")}
        </p>
      ) : null}
      {p?.status === "failed" ? (
        <div className="flex flex-col gap-2">
          {p.error ? <p className="m-0 text-ui text-destructive">{p.error}</p> : null}
          <pre
            aria-label={t("Вывод сервера")}
            className="m-0 max-h-64 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap"
          >
            {p.log.length > 0 ? p.log.join("\n") : t("вывода нет")}
          </pre>
        </div>
      ) : null}
      {p && p.status !== "failed" ? (
        <iframe
          title={t("Предпросмотр задачи")}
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

  if (files.isPending) return <LoadingState text={t("Загружаем снимки…")} rows={1} />;
  if (files.isError) {
    return <ErrorState error={files.error} title={t("Не удалось загрузить снимки:")} onRetry={() => void files.refetch()} />;
  }
  const pairs = shotPairs(files.data);

  return (
    <section aria-label={t("Снимки до и после")} className="flex flex-col gap-3">
      <h3 className="m-0 text-ui font-medium">{t("Снимки до и после")}</h3>
      {pairs.length === 0 ? (
        <EmptyState title={t("Снимков пока нет.")} description={t("Они появляются после закрытия задачи сайта.")} />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-4 p-0">
          {pairs.map((pr) => (
            <li key={pr.key} className="flex flex-col gap-1" aria-label={t("Страница {page}", { page: pr.page })}>
              <code className="font-mono text-xs text-muted-foreground">{pr.page}</code>
              <div className="grid gap-3 sm:grid-cols-2">
                {([["before", pr.before], ["after", pr.after]] as const).map(([label, f]) => {
                  const side = label === "before" ? t("Было") : t("Стало");
                  return f ? (
                    <button
                      key={label}
                      type="button"
                      aria-label={t("{side}: {page} — во весь экран", { side, page: pr.page })}
                      onClick={() => setOpen(f)}
                      className="flex flex-col gap-1 rounded-md border p-1 text-left focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="text-xs text-muted-foreground">{side}</span>
                      <img src={f.url} alt={`${side}: ${pr.page}`} className="w-full rounded-sm" loading="lazy" />
                    </button>
                  ) : (
                    <p key={label} className="m-0 rounded-md border p-3 text-xs text-muted-foreground">
                      {t("{side}: снимка нет", { side })}
                    </p>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={open !== null} onOpenChange={(v) => !v && setOpen(null)}>
        <DialogContent className="max-h-[95vh] max-w-[95vw] overflow-auto sm:max-w-[95vw]">
          <DialogTitle>{t("Снимок")}</DialogTitle>
          <DialogDescription>{open?.name}</DialogDescription>
          {open ? <img src={open.url} alt={open.name} className="w-full" /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
