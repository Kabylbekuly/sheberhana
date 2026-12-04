import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TaskEvent } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { InlineError, TextAreaField } from "@/components/app";
import { t } from "@/i18n";
import { noteTask, qk } from "../../api.ts";
import { useCanWrite } from "../../auth/viewer.ts";

/** Особые записи журнала выделяются цветом. */
export function eventMark(text: string): string {
  if (text.includes("ВОЗВРАЩЕНА С ПРОВЕРКИ") || text.includes("ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ")) return "mark-reject";
  if (text.includes("ОДОБРЕНО")) return "mark-ok";
  if (/\bHOLD\b/.test(text)) return "mark-hold";
  return "";
}

/** Цвет полосы слева у особых записей. */
const MARK_STYLE: Record<string, string> = {
  "mark-reject": "border-l-destructive bg-destructive/5",
  "mark-ok": "border-l-success bg-success/5",
  "mark-hold": "border-l-warning bg-warning/5",
};

export function Journal({ pid, taskId, events }: { pid: number; taskId: string; events: TaskEvent[] }) {
  const client = useQueryClient();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // наблюдатель читает журнал, но писать в него не может (права проверяет и сервис)
  const canWrite = useCanWrite(pid);
  const sorted = [...events].sort((a, b) => (a.time === b.time ? a.id - b.id : a.time < b.time ? -1 : 1));

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      await noteTask(pid, taskId, value);
      setText("");
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, taskId) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
      ]);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 text-ui" aria-label={t("Журнал")}>
      <h3 className="sr-only">{t("Журнал")}</h3>
      {sorted.length ? (
        <ol className="m-0 flex list-none flex-col p-0">
          {sorted.map((ev) => {
            const mark = eventMark(ev.text);
            return (
              <li
                key={ev.id}
                className={cn(
                  "border-l-2 border-l-transparent px-2 py-1 leading-relaxed break-words",
                  mark,
                  MARK_STYLE[mark],
                )}
              >
                <span className="font-mono text-xs whitespace-nowrap text-muted-foreground">{ev.time}</span>
                <span className="text-muted-foreground"> · </span>
                <span className="font-medium">{ev.who}</span>
                <span className="text-muted-foreground"> · </span>
                <span className="whitespace-pre-wrap">{ev.text}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="m-0 text-muted-foreground">{t("Записей нет.")}</p>
      )}
      {canWrite ? (
      <form className="m-0 flex flex-col gap-2 border-t border-border pt-3" onSubmit={submit} noValidate>
        <TextAreaField
          label={t("Запись в журнал")}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="flex items-center justify-end gap-2">
          <span className="text-xs text-muted-foreground">Cmd/Ctrl+Enter</span>
          <Button type="submit" size="sm" disabled={busy || !text.trim()} aria-busy={busy || undefined}>
            {busy ? t("Записать …") : t("Записать")}
          </Button>
        </div>
        <InlineError error={error} />
      </form>
      ) : (
        <p className="m-0 border-t border-border pt-3 text-xs text-muted-foreground">{t("Вы наблюдатель: читаете журнал, писать могут участники.")}</p>
      )}
    </section>
  );
}
