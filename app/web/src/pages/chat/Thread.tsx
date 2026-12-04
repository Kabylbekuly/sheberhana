import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { BotIcon } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Agent, MemberRole, RoomMemberView, RoomMessagePage, RoomMessageView, RoomTopic } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { InlineError, isMac } from "@/components/app";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { ago } from "../../format.ts";
import { Markdown } from "../../markdown/Markdown.tsx";
import { listRoomMessages, postRoomMessage, roomsKeys } from "../../api/rooms.ts";
import { CaseActions, useCaseAction } from "./CaseActions.tsx";
import { CapActions } from "./CapActions.tsx";
import { authorInfo, keyName, mentionAt, messageText, parseVerdict, roleMention, suggestRoles } from "./labels.ts";
import { allowedCaseActions } from "./permissions.ts";
import type { TopicSeed } from "./TopicList.tsx";
import { appendMessage } from "./use-room.ts";
import { canWriteIn, useViewer } from "../../auth/viewer.ts";
import { MessageAttachments, SourceBadge } from "./message/MessageAttachments.tsx";

/** Насколько близко к низу (px) лента считается «внизу» — тогда новые сообщения прокручивают её. */
const STICK_PX = 48;

const KIND_STYLE = {
  summary: { label: t("Итог"), box: "border-success/60 bg-success/10", tag: "bg-success text-success-foreground" },
  question: { label: t("Вопрос"), box: "border-warning/60 bg-warning/10", tag: "bg-warning text-warning-foreground" },
  proposal: { label: t("Предложение"), box: "border-info/60 bg-info/10", tag: "bg-info text-info-foreground" },
  action: { label: t("Действие"), box: "border-border bg-muted/40", tag: "bg-muted text-foreground" },
};

/** «Согласен» / «Нет» под предложением агента «дубликат / не баг», пока обращение в разборе. */
function VerdictButtons({ pid, topic, message }: { pid: number; topic: RoomTopic; message: RoomMessageView }) {
  const client = useQueryClient();
  const v = parseVerdict(message)!;
  const agree = useCaseAction(pid, topic);
  const refuse = useMutation({
    mutationFn: () => postRoomMessage(pid, { text: t("Нет, не согласен с предложением."), topic: topic.num, reply_to: message.id }),
    onSuccess: (m) => appendMessage(client, pid, topic.num, m),
  });
  const busy = agree.isPending || refuse.isPending;
  return (
    <div role="group" aria-label={t("Ответ на предложение")} className="flex flex-wrap items-center gap-1.5">
      <Button
        size="sm"
        disabled={busy}
        onClick={() =>
          agree.mutate(v.verdict === "duplicate" ? { action: "duplicate", of: v.of } : { action: "not_a_bug", reason: v.reason })
        }
      >
        {t("Согласен")}
      </Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => refuse.mutate()}>
        {t("Нет")}
      </Button>
      <InlineError error={agree.error ?? refuse.error} className="basis-full" />
    </div>
  );
}

export interface MessageProps {
  pid: number;
  message: RoomMessageView;
  members: readonly RoomMemberView[];
  agents: readonly Agent[];
  /** Открытая тема; `null` — общий чат. */
  topic: RoomTopic | null;
  /** Под этим сообщением — кнопки хода обращения (последнее системное в теме). */
  withActions: boolean;
  /** Может ли вошедший писать и действовать в проекте (наблюдателю — только чтение). */
  canWrite?: boolean | undefined;
  onMakeTopic?: ((seed: TopicSeed) => void) | undefined;
}

/** Одно сообщение: автор и роль (агент — значок и «роль · модель»); системное — приглушённой строкой. */
export function RoomMessage({ pid, message: m, members, agents, topic, withActions, canWrite = true, onMakeTopic }: MessageProps) {
  const actions = withActions && topic ? <CaseActions pid={pid} topic={topic} members={members} className="justify-center pt-1" /> : null;
  if (m.kind === "system") {
    return (
      <li data-part="message" data-kind="system" data-id={m.id} className="flex flex-col gap-1 px-2 text-center text-xs text-muted-foreground">
        <span className="[overflow-wrap:anywhere]">
          {m.text}
          <span className="ml-1 opacity-70" title={m.created}>
            · {ago(m.created)}
          </span>
        </span>
        <CapActions pid={pid} text={m.text} />
        {actions}
      </li>
    );
  }
  const who = authorInfo(m, members, agents);
  const style = m.kind === "message" ? null : KIND_STYLE[m.kind];
  const verdict = topic && topic.status === "triage" ? parseVerdict(m) : null;
  return (
    <li
      data-part="message"
      data-kind={m.kind}
      data-id={m.id}
      data-author={m.author}
      className={cn("group flex flex-col gap-0.5 rounded-md border border-transparent px-2 py-1.5", style?.box)}
    >
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs">
        {who.agent ? <BotIcon aria-label={t("агент")} className="size-3.5 self-center text-muted-foreground" /> : null}
        <span className="font-semibold text-foreground" data-part="author">
          {who.name}
        </span>
        {who.sub ? (
          <span className="text-muted-foreground" data-part="author-sub">
            {who.sub}
          </span>
        ) : null}
        <SourceBadge message={m} />
        {style ? (
          <span data-part="kind" className={cn("rounded px-1.5 py-px text-[11px] font-medium", style.tag)}>
            {style.label}
          </span>
        ) : null}
        <span className="ml-auto text-muted-foreground" title={m.created}>
          {ago(m.created)}
        </span>
      </div>
      <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
        <Markdown text={messageText(m)} />
      </div>
      <MessageAttachments message={m} />
      {canWrite && verdict && topic ? <VerdictButtons pid={pid} topic={topic} message={m} /> : null}
      {canWrite && topic === null && onMakeTopic ? (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => onMakeTopic({ from_message: m.id, title: m.text.split("\n")[0]!.slice(0, 120) })}
          >
            {t("Сделать темой")}
          </Button>
        </div>
      ) : null}
      {actions}
    </li>
  );
}

/** Поле ввода: текст в тему или общий чат, подсказка `@роль` по участникам (стрелки, Enter, Esc). */
function MessageInput({ pid, num, members, onSent }: { pid: number; num: number | null; members: readonly RoomMemberView[]; onSent: () => void }) {
  const client = useQueryClient();
  const fieldId = useId();
  const listId = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [menu, setMenu] = useState({ index: 0, closedAt: -1 });
  const pendingCaret = useRef<number | null>(null);
  const mention = mentionAt(text, caret);
  const options = mention && mention.start !== menu.closedAt ? suggestRoles(mention.query, members) : [];
  const open = options.length > 0;
  const active = open ? Math.min(menu.index, options.length - 1) : -1;

  const send = useMutation({
    mutationFn: (body: string) => postRoomMessage(pid, { text: body, ...(num !== null ? { topic: num } : {}) }),
    onSuccess: (m) => {
      appendMessage(client, pid, num, m);
      setText("");
      setCaret(0);
      onSent();
    },
  });
  const submit = () => {
    const body = text.trim();
    if (body && !send.isPending) send.mutate(body);
  };
  const pick = (role: MemberRole) => {
    if (!mention) return;
    const insert = `@${roleMention(role)} `;
    const next = text.slice(0, mention.start) + insert + text.slice(caret);
    const pos = mention.start + insert.length;
    setText(next);
    setCaret(pos);
    setMenu({ index: 0, closedAt: -1 });
    pendingCaret.current = pos;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
      return;
    }
    if (!open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setMenu((s) => ({ ...s, index: (active + step + options.length) % options.length }));
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pick(options[active]!);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ index: 0, closedAt: mention!.start });
    }
  };
  // курсор после вставленного `@роль ` — сразу после рендера с новым текстом
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null) return;
    pendingCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(pos, pos);
  }, [text]);
  const sync = (el: HTMLTextAreaElement) => setCaret(el.selectionStart ?? el.value.length);

  return (
    <div data-part="message-input" className="flex flex-col gap-2">
      <div className="relative">
        <label htmlFor={fieldId} className="sr-only">
          {t("Сообщение")}
        </label>
        <Textarea
          id={fieldId}
          ref={ref}
          value={text}
          rows={3}
          placeholder={t("Написать… @роль — позвать участника")}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          className="max-h-48"
          onChange={(e) => {
            setText(e.target.value);
            sync(e.target);
          }}
          onSelect={(e) => sync(e.currentTarget)}
          onKeyDown={onKeyDown}
        />
        {open ? (
          <ul
            id={listId}
            role="listbox"
            aria-label={t("Роли")}
            className="absolute bottom-full left-0 z-10 mb-1 max-h-56 w-full list-none overflow-auto rounded-md border border-border bg-popover p-1 shadow-md"
          >
            {options.map((r, i) => (
              <li
                key={r}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={cn("cursor-pointer rounded px-2 py-1 text-sm", i === active && "bg-accent text-accent-foreground")}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(r);
                }}
              >
                @{roleMention(r)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <InlineError error={send.error} title={t("Сообщение не отправлено")} />
      <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
        <span className="hidden sm:inline">{isMac() ? "⌘+Enter" : "Ctrl+Enter"}</span>
        <Button size="sm" disabled={!text.trim() || send.isPending} aria-busy={send.isPending || undefined} onClick={submit}>
          {t("Отправить")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Центр: лента общего чата или темы (раньше — по кнопке), «пишет…» и поле ввода. Под последним системным
 * сообщением обращения — кнопки его хода; у сообщения общего чата — «Сделать темой».
 */
export function Thread({
  pid,
  num,
  topic,
  page,
  members,
  agents,
  writing,
  onMakeTopic,
}: {
  pid: number;
  num: number | null;
  topic: RoomTopic | null;
  page: RoomMessagePage;
  members: readonly RoomMemberView[];
  agents: readonly Agent[];
  writing: readonly string[];
  onMakeTopic?: ((seed: TopicSeed) => void) | undefined;
}) {
  const client = useQueryClient();
  const feed = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const { messages } = page;
  const earlier = useMutation({
    mutationFn: () => listRoomMessages(pid, num, page.next_before!),
    onSuccess: (older) => {
      stick.current = false;
      client.setQueryData<RoomMessagePage>(roomsKeys.roomMessages(pid, num), (old) =>
        old
          ? { messages: [...older.messages.filter((m) => !old.messages.some((x) => x.id === m.id)), ...old.messages], next_before: older.next_before }
          : old,
      );
    },
  });
  const viewer = useViewer();
  // наблюдателю поле ввода и кнопки действий не показываем (SPR-46-WEB-LOGIN, SPR-50-WEB-ROOM_ACTOR); права проверяет сервис
  const canWrite = canWriteIn(viewer, pid);
  const lastSystem = topic && allowedCaseActions(viewer, pid, topic, members).length > 0 ? messages.findLast((m) => m.kind === "system")?.id : undefined;
  const names = writing.map((k) => keyName(k, members, agents));

  const last = messages.at(-1)?.id;
  useLayoutEffect(() => {
    const el = feed.current;
    if (stick.current && el) el.scrollTop = el.scrollHeight;
  }, [last, names.length]);

  return (
    <section data-part="thread-column" aria-label={topic ? t("Тред {code}", { code: topic.code }) : t("Общий чат")} className="flex min-h-0 min-w-0 flex-col gap-2">
      {page.next_before !== null ? (
        <Button size="sm" variant="ghost" className="self-center" disabled={earlier.isPending} onClick={() => earlier.mutate()}>
          {t("Показать раньше")}
        </Button>
      ) : null}
      {messages.length === 0 ? (
        <p data-part="thread-empty" className="m-0 rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
          {topic ? t("В теме пока нет сообщений.") : canWrite ? t("В общем чате пока тихо — напишите первым.") : t("В общем чате пока тихо.")}
        </p>
      ) : (
        <ol
          ref={feed}
          role="log"
          aria-label={t("Сообщения")}
          aria-live="polite"
          data-part="feed"
          className="m-0 flex max-h-[70vh] min-h-40 list-none flex-col gap-1.5 overflow-y-auto p-0 pr-1"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
          }}
        >
          {messages.map((m) => (
            <RoomMessage
              key={m.id}
              pid={pid}
              message={m}
              members={members}
              agents={agents}
              topic={topic}
              withActions={m.id === lastSystem}
              canWrite={canWrite}
              onMakeTopic={num === null ? onMakeTopic : undefined}
            />
          ))}
        </ol>
      )}
      <InlineError error={earlier.error} />
      {names.length > 0 ? (
        <p data-part="writing" className="m-0 text-xs text-muted-foreground" aria-live="polite">
          {t("Пишет: {names}…", { names: names.join(", ") })}
        </p>
      ) : null}
      {canWrite ? (
        <MessageInput
          pid={pid}
          num={num}
          members={members}
          onSent={() => {
            stick.current = true;
          }}
        />
      ) : (
        <p data-part="read-only" className="m-0 text-xs text-muted-foreground">
          {t("Вы наблюдатель: читаете чат, писать могут участники.")}
        </p>
      )}
    </section>
  );
}
