import { Link } from "react-router";
import type { OrchestraMessage, OrchestraRole } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { ago } from "../../../../format.ts";
import { Markdown } from "../../../../markdown/Markdown.tsx";
import { QuorumBadge } from "../QuorumBadge.tsx";
import { SOP_SECTION_LABEL, messageQuorumVerdict } from "../quorum.ts";
import { authorTitle, avatarColor, initials, snippet } from "./chat-rules.ts";

/** Метка и фон выделенных видов сообщений. */
const KIND_STYLE = {
  decision: { get label() { return t("Решение"); }, box: "border-success/60 bg-success/10", tag: "bg-success text-success-foreground" },
  task: { get label() { return t("Поручение"); }, box: "border-info/60 bg-info/10", tag: "bg-info text-info-foreground" },
  question: { get label() { return t("Вопрос"); }, box: "border-warning/60 bg-warning/10", tag: "bg-warning text-warning-foreground" },
} as const;

export function Avatar({ author, roles, className }: { author: string; roles: readonly OrchestraRole[]; className?: string }) {
  const title = authorTitle(author, roles);
  return (
    <span
      aria-hidden="true"
      data-part="avatar"
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white",
        avatarColor(author),
        className,
      )}
    >
      {initials(title)}
    </span>
  );
}

/** Кому: «всем», «владельцу» или `@роль` через запятую. */
function Recipients({ to, roles }: { to: readonly string[]; roles: readonly OrchestraRole[] }) {
  if (to.length === 0) return <span>{t("всем")}</span>;
  return (
    <span>
      {to.map((k, i) => (
        <span key={k}>
          {i > 0 ? ", " : null}
          {k === "owner" ? t("владельцу") : <span title={authorTitle(k, roles)}>@{k}</span>}
        </span>
      ))}
    </span>
  );
}

export type ChatMessageProps = {
  pid: number;
  message: OrchestraMessage;
  roles: readonly OrchestraRole[];
  /** Сообщение, на которое это — ответ (если оно в ленте). */
  replyTo?: OrchestraMessage | undefined;
  /** Показывать бейджи кворума (`Согласен (ACK)` / `Возражение`) на сообщениях ролей. */
  showQuorum?: boolean;
  now?: Date;
};

/**
 * Одно сообщение чата: аватар, автор, кому, текст.
 * Решение, поручение, вопрос и вердикт кворума — со своей меткой и фоном; системное — серой строкой по центру.
 */
export function ChatMessage({ pid, message: m, roles, replyTo, showQuorum = true, now }: ChatMessageProps) {
  if (m.kind === "system") {
    return (
      <li data-part="message" data-kind="system" data-id={m.id} className="px-2 text-center text-xs text-muted-foreground">
        <span className="[overflow-wrap:anywhere]">{m.text}</span>
        <span className="ml-1 opacity-70">· {ago(m.created, now)}</span>
      </li>
    );
  }
  const style = m.kind === "message" ? null : KIND_STYLE[m.kind];
  const verdict = showQuorum ? messageQuorumVerdict(m) : null;
  const verdictBox =
    verdict?.kind === "ACK"
      ? "border-success/60 bg-success/10"
      : verdict?.kind === "OBJECTION"
        ? "border-destructive/60 bg-destructive/10"
        : undefined;
  const author = authorTitle(m.author, roles);
  return (
    <li
      data-part="message"
      data-kind={m.kind}
      data-id={m.id}
      data-author={m.author}
      data-quorum={verdict?.kind}
      className={cn("flex gap-2 rounded-md border border-transparent px-2 py-1.5", style?.box ?? verdictBox)}
    >
      <Avatar author={m.author} roles={roles} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs">
          <span className="font-semibold text-foreground" data-part="author">
            {author}
          </span>
          <span className="text-muted-foreground" data-part="to">
            → <Recipients to={m.to} roles={roles} />
          </span>
          {style ? (
            <span data-part="kind" className={cn("rounded px-1.5 py-px text-[11px] font-medium", style.tag)}>
              {style.label}
              {m.kind === "question" && m.blocking ? t(" · ждёт ответа") : ""}
            </span>
          ) : null}
          {verdict ? (
            <>
              <QuorumBadge
                quorum={
                  verdict.kind === "ACK"
                    ? { status: "ACK" }
                    : { status: "OBJECTION", section: verdict.section, text: verdict.text }
                }
                className="h-4 px-1.5 py-0 text-[11px]"
              />
              {verdict.kind === "OBJECTION" ? (
                <span data-part="quorum-section" className="text-muted-foreground">
                  · {SOP_SECTION_LABEL[verdict.section]}
                </span>
              ) : null}
            </>
          ) : null}
          <span className="ml-auto text-muted-foreground" title={m.created}>
            {ago(m.created, now)}
          </span>
        </div>
        {replyTo ? (
          <div data-part="reply-to" className="truncate border-l-2 border-border pl-2 text-xs text-muted-foreground">
            {t("в ответ {author}: {text}", { author: authorTitle(replyTo.author, roles), text: snippet(replyTo.text) })}
          </div>
        ) : null}
        <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
          <Markdown text={m.text} />
        </div>
        {m.task_id ? (
          <div className="text-xs">
            <span className="text-muted-foreground">{t("Задача: ")}</span>
            <Link to={`/p/${pid}/tasks/${encodeURIComponent(m.task_id)}`} className="font-mono underline-offset-4 hover:underline">
              {m.task_id}
            </Link>
          </div>
        ) : null}
      </div>
    </li>
  );
}
