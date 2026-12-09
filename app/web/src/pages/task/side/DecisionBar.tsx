import { useEffect, useId, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, GitMergeIcon, GitPullRequestIcon, PauseIcon, Undo2Icon } from "lucide-react";
import { RETURN_TEXT_MAX } from "@sheberhana/shared";
import type { Task, TaskPanel, TaskPanelBlockers } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { InlineError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { createTaskPr, holdTask, qk } from "../../../api.ts";
import { diffKey, returnTask } from "../diff/api.ts";
import { isEmptyDraft, useReturnDrafts } from "../diff/drafts.ts";
import { mergeAndRate } from "../TaskRating.tsx";

type Action = keyof TaskPanelBlockers;

const LABEL: Record<Action, string> = {
  merge: "Влить",
  pr: "Создать PR",
  return: "Вернуть агенту",
  hold: "Отложить",
};

/** Причины, сгруппированные по тексту: «Влить, Создать PR — агент ещё работает». */
function reasons(blockers: TaskPanelBlockers, shown: Action[]): { actions: Action[]; why: string }[] {
  const out: { actions: Action[]; why: string }[] = [];
  for (const a of shown) {
    const why = blockers[a];
    if (!why) continue;
    const same = out.find((r) => r.why === why);
    if (same) same.actions.push(a);
    else out.push({ actions: [a], why });
  }
  return out;
}

/**
 * Кнопки решения сверху правой панели: «Влить» (очередь слияния), «Создать PR» (если у проекта GitHub),
 * «Вернуть агенту» с полем замечания (и замечаниями к строкам из «Изменений»), «Отложить». Каждая — одним
 * нажатием; что мешает, сервис говорит заранее (`panel.blockers`), и это видно под кнопками.
 * `returnRequest` растёт — открыть поле замечания (кнопка «Вернуть с замечанием» в шапке страницы).
 */
export function DecisionBar({
  pid,
  task,
  panel,
  returnRequest = 0,
}: {
  pid: number;
  task: Task;
  panel: TaskPanel | undefined;
  returnRequest?: number;
}) {
  const client = useQueryClient();
  const id = task.id;
  const drafts = useReturnDrafts(pid, id);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<string | null>(null);
  const [returning, setReturning] = useState(false);
  const textId = useId();
  const reasonsId = useId();

  useEffect(() => {
    if (returnRequest > 0) setReturning(true);
  }, [returnRequest]);

  const blockers = panel?.blockers;
  const prLink = task.pr_url && task.pr_number ? { url: task.pr_url, n: task.pr_number } : null;
  // «Создать PR» — только у проекта с GitHub; открытый PR — ссылка вместо кнопки
  const shown: Action[] = ["merge", ...(panel?.github && !prLink ? (["pr"] as const) : []), "return", "hold"];
  const blocked = (a: Action) => !panel || !!blockers?.[a] || busy !== null;

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: qk.task(pid, id) }),
      client.invalidateQueries({ queryKey: qk.tasks(pid) }),
      client.invalidateQueries({ queryKey: qk.taskPanel(pid, id) }),
      client.invalidateQueries({ queryKey: qk.taskCi(pid, id) }),
      client.invalidateQueries({ queryKey: diffKey(pid, id) }),
      client.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);

  async function act(a: Action, fn: () => Promise<string | null>) {
    if (busy) return;
    setBusy(a);
    setError(null);
    setResult(null);
    try {
      setResult(await fn());
      await refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  const merge = () =>
    act("merge", async () => {
      const r = await mergeAndRate(pid, id, { stars: null, why: "" });
      if (r.result === "merged") drafts.clear();
      return r.result === "merged" ? null : r.message;
    });

  const pr = () =>
    act("pr", async () => {
      const r = await createTaskPr(pid, id);
      notifyOk(t("Создать PR"), r.message);
      return r.message;
    });

  const hold = () =>
    act("hold", async () => {
      await holdTask(pid, id, t("Отложено владельцем из панели задачи"));
      notifyOk(t("На паузе"), id);
      return null;
    });

  const send = () =>
    act("return", async () => {
      await returnTask(pid, id, { text: drafts.draft.text.trim(), comments: drafts.draft.comments });
      drafts.clear();
      setReturning(false);
      notifyOk(t("Возвращена исполнителю с замечаниями"), id);
      return null;
    });

  const button = (a: Action, icon: ReactNode, onClick: () => void, variant: "default" | "outline" = "outline") => (
    <Button
      key={a}
      type="button"
      size="sm"
      variant={variant}
      data-decision={a}
      disabled={blocked(a)}
      aria-busy={busy === a || undefined}
      aria-describedby={blockers?.[a] ? reasonsId : undefined}
      title={blockers?.[a] ?? undefined}
      onClick={onClick}
    >
      {icon}
      {busy === a ? `${t(LABEL[a])} …` : t(LABEL[a])}
    </Button>
  );

  const why = blockers ? reasons(blockers, shown) : [];
  const lineComments = drafts.draft.comments.length;

  return (
    <div data-part="decisions" className="flex flex-col gap-2">
      <div role="group" aria-label={t("Решение по задаче")} className="flex flex-wrap items-center gap-2">
        {button("merge", <GitMergeIcon aria-hidden="true" />, () => void merge(), "default")}
        {prLink ? (
          <Button asChild size="sm" variant="outline" className="text-foreground! no-underline">
            <a href={prLink.url} target="_blank" rel="noreferrer" data-decision="pr-link">
              <ExternalLinkIcon aria-hidden="true" />
              {t("PR #{n}", { n: prLink.n })}
            </a>
          </Button>
        ) : shown.includes("pr") ? (
          button("pr", <GitPullRequestIcon aria-hidden="true" />, () => void pr())
        ) : null}
        {button("return", <Undo2Icon aria-hidden="true" />, () => setReturning((v) => !v))}
        {button("hold", <PauseIcon aria-hidden="true" />, () => void hold())}
      </div>
      {why.length ? (
        <ul id={reasonsId} data-part="blockers" className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-muted-foreground">
          {why.map((r) => (
            <li key={r.why}>
              <span className="font-medium text-foreground">{r.actions.map((a) => t(LABEL[a])).join(", ")}</span>
              {" — "}
              {t(r.why)}
            </li>
          ))}
        </ul>
      ) : null}
      {returning && !blockers?.return ? (
        <form
          data-part="return-form"
          className="m-0 flex flex-col gap-1.5 rounded-md border bg-card p-2"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label htmlFor={textId} className="text-xs font-medium">
            {t("Замечание агенту")}
          </label>
          <Textarea
            id={textId}
            autoFocus
            rows={3}
            maxLength={RETURN_TEXT_MAX}
            placeholder={t("Что исправить")}
            className="[field-sizing:fixed] resize-y bg-background"
            value={drafts.draft.text}
            disabled={busy !== null}
            onChange={(e) => drafts.setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setReturning(false);
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {lineComments ? t("и замечаний к строкам: {n}", { n: lineComments }) : t("Замечание к строке — «+» у строки в «Изменениях»")}
            </span>
            <span className="flex gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setReturning(false)}>
                {t("Отмена")}
              </Button>
              <Button type="submit" size="sm" disabled={isEmptyDraft(drafts.draft) || busy !== null} aria-busy={busy === "return" || undefined}>
                {t("Отправить агенту")}
              </Button>
            </span>
          </div>
        </form>
      ) : null}
      {error ? <InlineError error={error} /> : null}
      {result ? (
        <p role="status" data-part="decision-result" className="m-0 text-xs text-muted-foreground">
          {result}
        </p>
      ) : null}
    </div>
  );
}
