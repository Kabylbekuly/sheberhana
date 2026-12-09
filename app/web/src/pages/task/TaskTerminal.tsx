import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PauseIcon, PlayIcon, SendIcon } from "lucide-react";
import type { LiveDelivered, LiveSession, Task } from "@sheberhana/shared";
import { LIVE_INPUT_MAX } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { continueLive, getLive, listRuns, qk, sendLive, stopLive } from "../../api.ts";
import type { RunWithUsage } from "../../api.ts";
import { RunFeed } from "./runs/RunFeed.tsx";

/** `HH:MM` из `YYYY-MM-DD HH:MM:SS`. */
const hhmm = (ts: string | undefined) => (ts ? ts.slice(11, 16) : "");

/** Строка состояния сессии и её тон. */
function statusOf(live: LiveSession | undefined, task: Task): { text: string; tone: "run" | "wait" | "idle" } {
  if (live?.live) {
    if (live.state === "waiting") return { text: t("Агент ждёт вашего ответа до {time} — процесс жив", { time: hhmm(live.wait_until) }), tone: "wait" };
    if (live.state === "paused") return { text: t("Агент остановлен — ждёт «Продолжить» или сообщения до {time}", { time: hhmm(live.wait_until) }), tone: "wait" };
    return { text: t("Агент работает — можно писать ему в любой момент"), tone: "run" };
  }
  if (task.status === "hold") return { text: t("Сессия закрыта, задача на паузе: ответ продолжит ту же сессию агента"), tone: "idle" };
  return { text: t("Живой сессии нет: агент не запущен"), tone: "idle" };
}

const DELIVERED: Record<LiveDelivered, string> = {
  live: "Отправлено агенту",
  queued: "Дойдёт агенту после текущего шага",
  answer: "Ответ отправлен, агент продолжает ту же сессию",
};

/**
 * Окно «Терминал» задачи: живая лента последнего запуска (шаги, текст модели, команды и их вывод) и поле ввода —
 * владелец пишет агенту в любой момент, не только на вопрос; кнопки «Остановить» и «Продолжить».
 * Состояние сессии приходит событием `live.state` (events.ts), лента — по `run.event` (RunFeed).
 */
export function TaskTerminal({ pid, task }: { pid: number; task: Task }) {
  const client = useQueryClient();
  const id = task.id;
  const live = useQuery({ queryKey: qk.live(pid, id), queryFn: () => getLive(pid, id) });
  const runs = useQuery({ queryKey: qk.runs(pid, id), queryFn: () => listRuns(pid, id) });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState<string | null>(null);
  const inputId = useId();
  const hintId = useId();

  const session = live.data;
  const latest = (runs.data ?? []).reduce<RunWithUsage | null>((a, x) => (a === null || x.run.id > a.run.id ? x : a), null);
  const canWrite = session?.live === true || task.status === "hold";
  const status = statusOf(session, task);

  async function act(fn: () => Promise<LiveSession | null>) {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (next) client.setQueryData(qk.live(pid, id), next);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const value = text.trim();
    if (busy || value === "" || !canWrite) return;
    setSent(null);
    await act(async () => {
      const r = await sendLive(pid, id, value);
      setText("");
      setSent(t(DELIVERED[r.delivered]));
      void client.invalidateQueries({ queryKey: qk.task(pid, id) });
      return r.session;
    });
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  }

  let feed;
  if (runs.isPending) feed = <LoadingState rows={2} />;
  else if (runs.isError) feed = <InlineError error={runs.error} title={t("Запуски не загрузились")} />;
  else if (!latest) feed = <EmptyState title={t("запусков не было")} />;
  else feed = <RunFeed key={latest.run.id} pid={pid} run={latest.run} />;

  const running = session?.live === true && session.state === "running";
  const waiting = session?.live === true && (session.state === "paused" || session.state === "waiting");

  return (
    <section data-part="terminal" aria-label={t("Терминал агента")} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" data-tone={status.tone} className="m-0 flex min-w-0 items-center gap-2 text-sm">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full",
              status.tone === "run" && "animate-pulse bg-success motion-reduce:animate-none",
              status.tone === "wait" && "bg-warning",
              status.tone === "idle" && "bg-muted-foreground/40",
            )}
          />
          <span className="min-w-0">{status.text}</span>
          {session?.queued ? (
            <span className="text-xs text-muted-foreground">{t("в очереди: {n}", { n: session.queued })}</span>
          ) : null}
        </p>
        <div className="flex gap-1.5">
          <Button type="button" variant="outline" size="sm" disabled={busy || !running} onClick={() => void act(() => stopLive(pid, id))}>
            <PauseIcon aria-hidden="true" />
            {t("Остановить")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy || !waiting} onClick={() => void act(() => continueLive(pid, id))}>
            <PlayIcon aria-hidden="true" />
            {t("Продолжить")}
          </Button>
        </div>
      </div>
      {feed}
      <form data-part="terminal-input" className="m-0 flex flex-col gap-1.5" onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor={inputId} className="text-sm font-medium">
          {task.status === "hold" && !running ? t("Ответ агенту") : t("Сообщение агенту")}
        </label>
        <div className="flex items-end gap-2">
          <Textarea
            id={inputId}
            rows={2}
            value={text}
            maxLength={LIVE_INPUT_MAX}
            disabled={busy || !canWrite}
            aria-describedby={hintId}
            className="min-h-0 flex-1 resize-y font-mono text-xs [field-sizing:fixed]"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
          />
          <Button type="submit" size="sm" disabled={busy || !canWrite || text.trim() === ""} aria-busy={busy || undefined}>
            <SendIcon aria-hidden="true" />
            {t("Отправить")}
          </Button>
        </div>
        <p id={hintId} className="m-0 text-xs text-muted-foreground">
          {canWrite ? t("⌘/Ctrl+Enter — отправить. Например: «стоп, делай иначе: …»") : t("Писать можно, пока агент работает или ждёт ответа")}
        </p>
        <p aria-live="polite" className="m-0 text-xs text-success empty:hidden">
          {sent}
        </p>
        <InlineError error={error ?? (live.isError ? live.error : null)} />
      </form>
    </section>
  );
}
