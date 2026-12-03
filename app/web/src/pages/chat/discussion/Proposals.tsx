import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CreateRoomProposalInput, ProposalView, RoomTopic } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, PromptDialog, TextAreaField, TextField } from "@/components/app";
import { cn } from "@/lib/utils";
import { proposeInDiscussion, voteProposal } from "../../../api/room-discussion.ts";
import { canWriteIn, useViewer, type Viewer } from "../../../auth/viewer.ts";
import { displayActor, viewerVote } from "../permissions.ts";
import { refreshRoom } from "../use-room.ts";
import { isDiscussionClosed, proposalStatusText } from "./labels.ts";

/** Счёт «за / против» одной стороны: люди или агенты. */
function Score({ who, score }: { who: "люди" | "агенты"; score: ProposalView["score"] }) {
  return (
    <span data-part={who === "люди" ? "score-people" : "score-agents"} className={cn("whitespace-nowrap", who === "агенты" && "text-muted-foreground")}>
      {who}: 👍 {score.for} · 👎 {score.against}
    </span>
  );
}

function ProposalItem({
  p,
  all,
  viewer,
  canVote,
  busy,
  voteError,
  onVote,
}: {
  p: ProposalView;
  all: readonly ProposalView[];
  viewer: Viewer;
  canVote: boolean;
  busy: boolean;
  voteError?: unknown;
  onVote: (p: ProposalView, value: 1 | -1) => void;
}) {
  const mine = viewerVote(p, viewer);
  const against = p.votes.filter((v) => v.value === -1 && v.reason);
  return (
    <li data-part="proposal" data-status={p.status} aria-label={`П-${p.num}`} className="flex flex-col gap-1 rounded-md border border-border p-2 text-sm">
      <div className="flex items-baseline gap-1.5">
        <span className="font-mono text-xs font-semibold">П-{p.num}</span>
        <span className="text-muted-foreground">·</span>
        <span className={cn("min-w-0 flex-1 font-medium [overflow-wrap:anywhere]", p.status !== "open" && p.status !== "chosen" && "line-through opacity-70")}>
          {p.title}
        </span>
      </div>
      <span data-part="proposal-status" className={cn("text-xs", p.status === "chosen" ? "font-semibold text-foreground" : "text-muted-foreground")}>
        {proposalStatusText(p, all)}
      </span>
      {p.body ? <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{p.body}</p> : null}
      {p.pros ? <p className="m-0 whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">Плюсы: {p.pros}</p> : null}
      {p.cons ? <p className="m-0 whitespace-pre-wrap text-xs [overflow-wrap:anywhere]">Минусы: {p.cons}</p> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <Score who="люди" score={p.score} />
        <Score who="агенты" score={p.agent_score} />
      </div>
      {against.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-muted-foreground" aria-label={`Возражения П-${p.num}`}>
          {against.map((v) => (
            <li key={v.voter} className="[overflow-wrap:anywhere]">
              👎 {displayActor(v.voter, viewer)}: {v.reason}
            </li>
          ))}
        </ul>
      ) : null}
      {canVote && p.status === "open" ? (
        <div role="group" aria-label={`Голос за П-${p.num}`} className="flex flex-wrap gap-1.5">
          <Button size="sm" variant={mine === 1 ? "default" : "outline"} aria-pressed={mine === 1} disabled={busy} onClick={() => onVote(p, 1)}>
            👍 За
          </Button>
          <Button size="sm" variant={mine === -1 ? "default" : "outline"} aria-pressed={mine === -1} disabled={busy} onClick={() => onVote(p, -1)}>
            👎 Против…
          </Button>
          <InlineError error={voteError} title="Голос не учтён" className="basis-full" />
        </div>
      ) : null}
    </li>
  );
}

/** Форма «Предложить»: заголовок, суть, плюсы и минусы. */
function ProposeDialog({
  topic,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  topic: RoomTopic;
  busy: boolean;
  error: unknown;
  onConfirm: (body: CreateRoomProposalInput) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [pros, setPros] = useState("");
  const [cons, setCons] = useState("");
  const [empty, setEmpty] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      setEmpty(true);
      return;
    }
    onConfirm({ title: title.trim(), body: body.trim(), pros: pros.trim(), cons: cons.trim() });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Предложение в {topic.code}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          <TextField label="Заголовок" required value={title} error={empty && !title.trim() ? "Заполните поле" : undefined} onChange={(e) => setTitle(e.target.value)} />
          <TextAreaField label="Суть" rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
          <TextAreaField label="Плюсы" rows={2} value={pros} onChange={(e) => setPros(e.target.value)} />
          <TextAreaField label="Минусы" rows={2} value={cons} onChange={(e) => setCons(e.target.value)} />
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Отмена
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              Предложить
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Предложения обсуждения: «П-3 · заголовок», суть, плюсы и минусы, счёт людей и отдельно агентов, статус;
 * 👍/👎 участника (👎 — с причиной) и «Предложить». В закрытом обсуждении и у наблюдателя — только чтение.
 */
export function Proposals({ pid, topic, proposals }: { pid: number; topic: RoomTopic; proposals: readonly ProposalView[] }) {
  const client = useQueryClient();
  const viewer = useViewer();
  const [against, setAgainst] = useState<ProposalView | null>(null);
  const [proposing, setProposing] = useState(false);
  const vote = useMutation({
    mutationFn: (v: { id: number; value: 1 | -1; reason?: string }) =>
      voteProposal(pid, v.id, { value: v.value, ...(v.reason ? { reason: v.reason } : {}) }),
    onSuccess: () => {
      refreshRoom(client, pid);
      setAgainst(null);
    },
  });
  const propose = useMutation({
    mutationFn: (body: CreateRoomProposalInput) => proposeInDiscussion(pid, topic.num, body),
    onSuccess: () => {
      refreshRoom(client, pid);
      setProposing(false);
    },
  });
  const canAct = !isDiscussionClosed(topic) && canWriteIn(viewer, pid);
  const failedId = against === null && vote.error ? vote.variables?.id : undefined;
  const orphanVoteError = against === null && vote.error && !proposals.some((p) => p.id === failedId && p.status === "open") ? vote.error : null;

  const onVote = (p: ProposalView, value: 1 | -1) => {
    vote.reset();
    if (value === 1) vote.mutate({ id: p.id, value });
    else setAgainst(p);
  };

  return (
    <section aria-label="Предложения" data-part="proposals" className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 text-xs font-semibold text-muted-foreground">Предложения</h3>
        {canAct ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              propose.reset();
              setProposing(true);
            }}
          >
            Предложить
          </Button>
        ) : null}
      </div>
      {proposals.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">Предложений пока нет.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {proposals.map((p) => (
            <ProposalItem
              key={p.id}
              p={p}
              all={proposals}
              viewer={viewer}
              canVote={canAct}
              busy={vote.isPending}
              voteError={failedId === p.id ? vote.error : null}
              onVote={onVote}
            />
          ))}
        </ul>
      )}
      <InlineError error={orphanVoteError} title="Голос не учтён" />
      {against ? (
        <PromptDialog
          open
          title={`Против П-${against.num}`}
          label="Почему против"
          required
          multiline
          confirmLabel="Голосовать против"
          busy={vote.isPending}
          error={vote.error}
          onConfirm={(reason) => vote.mutate({ id: against.id, value: -1, reason })}
          onClose={() => setAgainst(null)}
        />
      ) : null}
      {proposing ? <ProposeDialog topic={topic} busy={propose.isPending} error={propose.error} onConfirm={(b) => propose.mutate(b)} onClose={() => setProposing(false)} /> : null}
    </section>
  );
}
