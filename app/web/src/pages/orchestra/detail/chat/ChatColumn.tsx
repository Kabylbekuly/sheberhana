import { Fragment, useLayoutEffect, useMemo, useRef } from "react";
import { t } from "@/i18n";

import { COLUMN_TITLE, type ColumnProps } from "../columns.ts";
import { ChatMessage } from "./ChatMessage.tsx";
import { authorTitle, inputBlockedReason, openOwnerQuestions } from "./chat-rules.ts";
import { OwnerInput } from "./OwnerInput.tsx";

/** Насколько близко к низу (px) лента считается «внизу» — тогда новые сообщения прокручивают её. */
const STICK_PX = 48;

/**
 * Колонка «Чат»: лента сообщений сборки с разделителями раундов и поле владельца.
 * Новые сообщения прокручивают ленту вниз, если владелец не листает выше.
 */
export function ChatColumn({ pid, detail, readOnly }: ColumnProps) {
  const { messages, roles } = detail;
  const feed = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const questions = useMemo(() => openOwnerQuestions(messages), [messages]);
  const blocked = inputBlockedReason(detail, readOnly);
  const writing = detail.writing.map((k) => authorTitle(k, roles));

  const toBottom = () => {
    const el = feed.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  const last = messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (stick.current) toBottom();
  }, [last, messages.length, writing.length]);

  return (
    <section data-part="chat-column" aria-labelledby="orchestra-chat-title" className="flex min-h-0 min-w-0 flex-col gap-2">
      <h2 id="orchestra-chat-title" className="m-0 text-sm font-semibold">
        {COLUMN_TITLE.chat}
      </h2>

      {messages.length === 0 ? (
        <p data-part="chat-empty" className="m-0 rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
          {t("Сообщений пока нет — чат начнётся после одобрения ролей.")}
        </p>
      ) : (
        <ol
          ref={feed}
          role="log"
          aria-label={t("Сообщения чата")}
          aria-live="polite"
          data-part="chat-feed"
          className="m-0 flex max-h-[70vh] min-h-40 list-none flex-col gap-1.5 overflow-y-auto p-0 pr-1"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
          }}
        >
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const sep = m.round > 0 && (prev === undefined || prev.round !== m.round);
            return (
              <Fragment key={m.id}>
                {sep ? (
                  <li data-part="round" role="separator" aria-label={t("Раунд {n}", { n: m.round })} className="flex items-center gap-2 py-1 text-[11px] text-muted-foreground">
                    <span className="h-px flex-1 bg-border" />
                    {t("Раунд {n}", { n: m.round })}
                    <span className="h-px flex-1 bg-border" />
                  </li>
                ) : null}
                <ChatMessage
                  pid={pid}
                  message={m}
                  roles={roles}
                  replyTo={m.reply_to === null ? undefined : byId.get(m.reply_to)}
                  showQuorum={detail.orchestra.kind !== "idea"}
                />
              </Fragment>
            );
          })}
        </ol>
      )}

      {writing.length > 0 && !readOnly ? (
        <p data-part="writing" className="m-0 text-xs text-muted-foreground" aria-live="polite">
          {t("Пишет: {names}…", { names: writing.join(", ") })}
        </p>
      ) : null}

      {blocked ? (
        <p data-part="input-blocked" className="m-0 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
          {blocked}
        </p>
      ) : (
        <OwnerInput
          detail={detail}
          questions={questions}
          onSent={() => {
            stick.current = true;
          }}
        />
      )}
    </section>
  );
}
