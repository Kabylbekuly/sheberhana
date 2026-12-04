import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { DiscussionNext, RoomTopic } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { InlineError, PromptDialog, notifyOk } from "@/components/app";
import { acceptDiscussion, reworkDiscussion } from "../../../api/room-discussion.ts";
import { useViewer } from "../../../auth/viewer.ts";
import { canConcludeTopic } from "../permissions.ts";
import { refreshRoom } from "../use-room.ts";
import { CONCLUSION_PARTS, NEXT_OPTIONS, acceptedLinks, parseConclusion } from "./labels.ts";

/** Окно «Принять»: что сделать дальше — создать задачи, в оркестр или ничего. */
function AcceptDialog({
  topic,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  topic: RoomTopic;
  busy: boolean;
  error: unknown;
  onConfirm: (next: DiscussionNext) => void;
  onClose: () => void;
}) {
  const [next, setNext] = useState<DiscussionNext>("tasks");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy) onConfirm(next);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("Принять вывод {code}", { code: topic.code })}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          <p className="m-0 text-sm text-muted-foreground">{t("Вывод станет решением проекта в базе знаний. Что сделать дальше?")}</p>
          <RadioGroup aria-label={t("Дальше")} className="flex flex-col gap-2" value={next} onValueChange={(v) => setNext(v as DiscussionNext)}>
            {NEXT_OPTIONS.map((o) => {
              const id = `discussion-next-${o.value}`;
              return (
                <div key={o.value} className="flex items-start gap-2">
                  <RadioGroupItem id={id} value={o.value} aria-label={o.label} className="mt-0.5" />
                  <label htmlFor={id} className="flex cursor-pointer flex-col">
                    <span className="text-sm font-medium">{o.label}</span>
                    <span className="text-xs text-muted-foreground">{o.hint}</span>
                  </label>
                </div>
              );
            })}
          </RadioGroup>
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {t("Принять вывод")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Вывод обсуждения: четыре блока (Решили, Отбросили, Открыто, Дальше); в статусе «вывод» — «Принять» (с выбором
 * следующего шага) и «Доработать…» (комментарий). После «Принять» — ссылки на решение и на план или оркестр.
 */
export function Conclusion({ pid, topic }: { pid: number; topic: RoomTopic }) {
  const client = useQueryClient();
  const viewer = useViewer();
  const [dialog, setDialog] = useState<"accept" | "rework" | null>(null);
  const done = () => {
    refreshRoom(client, pid);
    setDialog(null);
  };
  const accept = useMutation({
    mutationFn: (next: DiscussionNext) => acceptDiscussion(pid, topic.num, { next }),
    onSuccess: () => {
      notifyOk(t("Вывод {code} принят", { code: topic.code }));
      done();
    },
  });
  const rework = useMutation({ mutationFn: (comment: string) => reworkDiscussion(pid, topic.num, { comment }), onSuccess: done });

  if (!topic.conclusion?.trim()) return null;
  const parts = parseConclusion(topic.conclusion);
  const links = acceptedLinks(pid, topic);
  const canAct = topic.status === "conclusion" && canConcludeTopic(viewer, pid, topic);

  return (
    <section aria-label={t("Вывод")} data-part="conclusion" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-semibold text-muted-foreground">{t("Вывод")}</h3>
      <dl className="m-0 flex flex-col gap-1.5 rounded-md bg-muted/50 p-2 text-sm">
        {CONCLUSION_PARTS.map(([k, title]) => (
          <div key={k} data-part={`conclusion-${k}`}>
            <dt className="font-semibold">{t(title)}</dt>
            <dd className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{parts[k] || "—"}</dd>
          </div>
        ))}
      </dl>
      {canAct ? (
        <div role="group" aria-label={t("Вывод {code}", { code: topic.code })} className="flex flex-wrap gap-1.5">
          <Button
            size="sm"
            onClick={() => {
              accept.reset();
              rework.reset();
              setDialog("accept");
            }}
          >
            {t("Принять")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              accept.reset();
              rework.reset();
              setDialog("rework");
            }}
          >
            {t("Доработать…")}
          </Button>
          {dialog === null ? <InlineError error={accept.error ?? rework.error} className="basis-full" /> : null}
        </div>
      ) : null}
      {links.length > 0 ? (
        <ul aria-label={t("Итог обсуждения")} data-part="accepted-links" className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {links.map((l) => (
            <li key={l.key} data-link={l.key}>
              <Link to={l.to} className="underline underline-offset-4">
                {l.label}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {dialog === "accept" ? (
        <AcceptDialog topic={topic} busy={accept.isPending} error={accept.error} onConfirm={(next) => accept.mutate(next)} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === "rework" ? (
        <PromptDialog
          open
          title={t("Доработать {code}", { code: topic.code })}
          label={t("Что доработать")}
          required
          multiline
          confirmLabel={t("Вернуть на доработку")}
          busy={rework.isPending}
          error={rework.error}
          onConfirm={(comment) => rework.mutate(comment)}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </section>
  );
}
