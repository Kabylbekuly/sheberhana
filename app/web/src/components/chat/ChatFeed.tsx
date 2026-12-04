import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useParams } from "react-router";
import { BotIcon, MessageSquareQuoteIcon, UserIcon } from "lucide-react";
import { parseChatCard, type Agent, type ChatMessage } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { ago } from "../../format.ts";
import { Markdown } from "../../markdown/Markdown.tsx";
import { formatAuthor } from "./labels.ts";
import { ChatCard } from "./cards/ChatCard.tsx";

/** Расстояние до нижнего края (px), при котором лента считается прижатой к низу. */
const STICK_PX = 48;

export interface ChatFeedProps {
  messages: readonly ChatMessage[];
  /** Агенты проекта — для подписи сообщений `agent:<id>`. */
  agents?: readonly Agent[];
  /** Карта `role_key → название роли` (этап 3: «Архитектор · GPT»). */
  roleLabels?: Readonly<Record<string, string>>;
  /** Есть ли более старые сообщения выше текущей ленты. */
  hasMore?: boolean;
  /** Идёт догрузка более старых сообщений. */
  loadingEarlier?: boolean;
  /** Запросить более старые сообщения. */
  onLoadEarlier?: () => void;
  /** Первичная загрузка ленты (когда сообщений ещё нет). */
  loading?: boolean;
  /** Ошибка загрузки ленты или догрузки. */
  error?: unknown;
  /** Повтор загрузки при ошибке. */
  onRetry?: () => void;
  /** Заголовок пустого состояния. */
  emptyTitle?: string;
  /** Пояснение пустого состояния. */
  emptyDescription?: string;
  /** Дополнительный блок в конце прокручиваемой области (например, `TurnProgress`). */
  footer?: ReactNode;
  /** Опорное время для относительной даты («5 мин назад»). */
  now?: Date;
  /** Проект чата — для карточек; нет — из адреса `/p/:pid/…`. */
  projectId?: number;
  /** Режим выделения: флажок у сообщений владельца и модели (у системных и карточек — нет). */
  selectable?: boolean;
  /** Выделенные сообщения. */
  selectedIds?: ReadonlySet<number> | readonly number[];
  /** Переключить выделение сообщения. */
  onToggleSelect?: (id: number) => void;
  className?: string;
}

/** Карточка в ленте; проект — из пропса или из адреса (роутер нужен только лентам с карточками). */
function FeedCard({ message, projectId, latest, now }: { message: ChatMessage; projectId?: number; latest: boolean; now?: Date }) {
  const params = useParams();
  const pid = projectId ?? Number(params.pid);
  const card = parseChatCard(message.text);
  const ok = card !== null && Number.isInteger(pid) && pid > 0;
  return (
    <li
      data-part="message"
      data-kind="card"
      data-id={message.id}
      data-card={card?.type}
      className={ok ? "flex flex-col gap-1" : "px-2 py-1 text-center text-xs text-muted-foreground"}
    >
      {ok ? (
        <>
          <ChatCard pid={pid} chatId={message.chat_id} card={card} latest={latest} />
          <time dateTime={message.created} title={message.created} className="self-end text-xs text-muted-foreground">
            {ago(message.created, now)}
          </time>
        </>
      ) : (
        <span data-part="body">{t("Карточка, которую сайт не умеет показать")}</span>
      )}
    </li>
  );
}

/** Для каждой задачи — id сообщения с последней карточкой вопроса (у прежних вопрос уже сменился). */
function latestQuestions(messages: readonly ChatMessage[]): Map<string, { id: number; event: number }> {
  const out = new Map<string, { id: number; event: number }>();
  for (const m of messages) {
    if (m.kind !== "card") continue;
    const c = parseChatCard(m.text);
    if (c?.type !== "question") continue;
    const prev = out.get(c.task_id);
    if (!prev || c.event_id > prev.event || (c.event_id === prev.event && m.id > prev.id)) {
      out.set(c.task_id, { id: m.id, event: c.event_id });
    }
  }
  return out;
}

function FeedMessage({
  message,
  agents,
  roleLabels,
  now,
  select,
}: {
  message: ChatMessage;
  agents: readonly Agent[];
  roleLabels?: Readonly<Record<string, string>>;
  now?: Date;
  select?: { checked: boolean; onToggle: (id: number) => void };
}) {
  if (message.kind === "system" || message.author === "system") {
    return (
      <li
        data-part="message"
        data-kind="system"
        data-id={message.id}
        className="px-2 py-1 text-center text-xs text-muted-foreground"
      >
        <span data-part="body" className="[overflow-wrap:anywhere]">
          {message.text}
        </span>
        <time dateTime={message.created} title={message.created} className="ml-1.5 opacity-75">
          · {ago(message.created, now)}
        </time>
      </li>
    );
  }

  const who = formatAuthor(message, agents, roleLabels);
  const isOwner = who.kind === "owner";
  const isCritique = message.kind === "critique";

  return (
    <li
      data-part="message"
      data-kind={message.kind}
      data-id={message.id}
      data-author={message.author}
      data-role={message.role_key ?? undefined}
      data-selected={select ? select.checked : undefined}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border px-3 py-2.5",
        isOwner
          ? "border-border/80 bg-secondary/55"
          : isCritique
            ? "border-amber-500/40 border-l-4 border-l-amber-500/70 bg-amber-500/5"
            : "border-border/50 bg-card/70",
        select?.checked && "border-primary/60 ring-1 ring-primary/40",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
        {select ? (
          <Checkbox
            data-part="select"
            checked={select.checked}
            onCheckedChange={() => select.onToggle(message.id)}
            aria-label={t("Выделить сообщение: {name}, {when}", { name: who.name, when: ago(message.created, now) })}
            className="mr-0.5"
          />
        ) : null}
        {isOwner ? (
          <UserIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : isCritique ? (
          <MessageSquareQuoteIcon aria-hidden="true" className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <BotIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        )}
        <span data-part="author" className="font-semibold text-foreground">
          {who.name}
          {who.model ? (
            <span data-part="author-model" className="font-normal text-muted-foreground">
              {" · "}
              {who.model}
            </span>
          ) : null}
        </span>
        {isCritique ? (
          <span
            data-part="critique-badge"
            className="rounded-full border border-amber-500/40 px-1.5 py-px text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            {t("критика")}
          </span>
        ) : null}
        <time dateTime={message.created} title={message.created} className="ml-auto shrink-0 text-muted-foreground">
          {ago(message.created, now)}
        </time>
      </div>
      <div data-part="body" className="min-w-0 text-ui [overflow-wrap:anywhere]">
        <Markdown text={message.text} />
      </div>
    </li>
  );
}

/**
 * Лента сообщений чата: порядок из `messages`, Markdown для обычных сообщений,
 * системные строки по центру без Markdown, кнопка «Раньше» и автопрокрутка вниз.
 */
export function ChatFeed({
  messages,
  agents = [],
  roleLabels,
  hasMore = false,
  loadingEarlier = false,
  onLoadEarlier,
  loading = false,
  error,
  onRetry,
  emptyTitle = t("Сообщений пока нет"),
  emptyDescription = t("Напишите сообщение ниже, чтобы начать разговор."),
  footer,
  now,
  projectId,
  selectable = false,
  selectedIds,
  onToggleSelect,
  className,
}: ChatFeedProps) {
  const selected = useMemo(() => new Set<number>(selectedIds ?? []), [selectedIds]);
  const questions = useMemo(() => latestQuestions(messages), [messages]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prevLastIdRef = useRef<number | undefined>(undefined);
  const prevFirstIdRef = useRef<number | undefined>(undefined);
  const prevScrollHeightRef = useRef(0);

  const firstId = messages[0]?.id;
  const lastId = messages.at(-1)?.id;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const prevLast = prevLastIdRef.current;
    const prevFirst = prevFirstIdRef.current;
    const prepended =
      prevFirst !== undefined && firstId !== undefined && firstId !== prevFirst && lastId === prevLast;

    if (prepended) {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) el.scrollTop += delta;
    } else if (stickRef.current && (lastId !== prevLast || footer !== undefined)) {
      el.scrollTop = el.scrollHeight;
    }

    prevFirstIdRef.current = firstId;
    prevLastIdRef.current = lastId;
    prevScrollHeightRef.current = el.scrollHeight;
  }, [firstId, lastId, messages.length, footer]);

  if (loading && messages.length === 0) {
    return (
      <div data-slot="chat-feed" className={cn("flex min-h-0 flex-1 flex-col justify-center px-3 py-4", className)}>
        <LoadingState text={t("Загрузка сообщений…")} />
      </div>
    );
  }

  if (error && messages.length === 0) {
    return (
      <div data-slot="chat-feed" className={cn("flex min-h-0 flex-1 flex-col justify-center px-3 py-4", className)}>
        <ErrorState error={error} title={t("Не удалось загрузить сообщения")} onRetry={onRetry} />
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      data-slot="chat-feed"
      className={cn("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3", className)}
      onScroll={(e) => {
        const el = e.currentTarget;
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
        prevScrollHeightRef.current = el.scrollHeight;
      }}
    >
      {hasMore ? (
        <div className="flex justify-center">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loadingEarlier || !onLoadEarlier}
            aria-busy={loadingEarlier || undefined}
            onClick={() => {
              stickRef.current = false;
              if (scrollRef.current) prevScrollHeightRef.current = scrollRef.current.scrollHeight;
              onLoadEarlier?.();
            }}
          >
            {loadingEarlier ? <Spinner aria-hidden="true" role="presentation" className="size-3.5" /> : null}
            {t("Раньше")}
          </Button>
        </div>
      ) : null}

      {error ? <InlineError error={error} title={t("Не удалось загрузить сообщения")} /> : null}

      {messages.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState title={emptyTitle} description={emptyDescription} />
        </div>
      ) : (
        <ol
          role="log"
          aria-label={t("Сообщения чата")}
          aria-live="polite"
          data-part="feed-list"
          className="m-0 flex list-none flex-col gap-2.5 p-0"
        >
          {messages.map((m) => {
            if (m.kind === "card") {
              const c = parseChatCard(m.text);
              const latest = c?.type !== "question" || questions.get(c.task_id)?.id === m.id;
              return <FeedCard key={m.id} message={m} projectId={projectId} latest={latest} now={now} />;
            }
            const canSelect =
              selectable && !!onToggleSelect && (m.kind === "message" || m.kind === "critique") && m.author !== "system";
            return (
              <FeedMessage
                key={m.id}
                message={m}
                agents={agents}
                roleLabels={roleLabels}
                now={now}
                select={canSelect ? { checked: selected.has(m.id), onToggle: onToggleSelect } : undefined}
              />
            );
          })}
        </ol>
      )}

      {footer ? <div data-part="feed-footer">{footer}</div> : null}
    </div>
  );
}
