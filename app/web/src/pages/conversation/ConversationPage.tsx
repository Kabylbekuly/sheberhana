import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveIcon, ArchiveRestoreIcon, ListChecksIcon, MoreHorizontalIcon, PanelRightIcon, PencilIcon } from "lucide-react";
import type { Chat, ChatCritiqueState, ChatRole, ChatTurnState, ChatView } from "@sheberhana/shared";

import { EmptyState, ErrorState, LoadingState, Page, PageHeader, PromptDialog, notifyError } from "@/components/app";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { ChatComposer, ChatFeed, ChatRoles, TurnProgress, formatAgentOption, useChatLinks } from "@/components/chat";
import { t } from "@/i18n";
import {
  ApiError,
  addChatRole,
  listModels,
  listRoles,
  postChatMessage,
  qk,
  removeChatRole,
  startCritique,
  stopChatTurn,
  updateChat,
  updateChatRole,
} from "../../api.ts";
import { useCanWrite } from "../../auth/viewer.ts";
import { money } from "../../format.ts";
import { putMessage, useConversation } from "./use-conversation.ts";
import { ChatSelectionBar, readExcerpt, useChatSelection } from "./ChatSelectionBar.tsx";
import { ChatTasksPanel } from "./ChatTasksPanel.tsx";

/** Этапы чата в шапке (SPR-65): текущий выделен. */
const STAGES = [
  { key: "discussion", get label() { return t("Обсуждение"); } },
  { key: "tasks", get label() { return t("Задачи"); } },
  { key: "work", get label() { return t("В работе"); } },
  { key: "done", get label() { return t("Готово"); } },
] as const;

/**
 * Страница чата проекта `/p/:pid/c/:id`: лента, живой ход модели, отправка, остановка, модель, имя и архив.
 * Шапка как в Claude: название (клик — переименовать), рядом «⋯» с редкими действиями и расход; «Новый чат» — в меню слева.
 * Выделенные сообщения или текст → «Создать задачу» / «Создать план»; справа — «Задачи чата» (на узком экране — по кнопке в шапке).
 */
export function ConversationPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.id);
  const valid = Number.isInteger(pid) && pid > 0 && Number.isInteger(id) && id > 0;

  const c = useConversation(pid, id, valid);
  const draft = useCarriedDraft(`${pid}:${id}`);

  if (!valid || (c.chat.error instanceof ApiError && c.chat.error.status === 404)) {
    return (
      <Page header={<PageHeader />}>
        <EmptyState
          title={t("Чат не найден")}
          description={t("Возможно, его удалили или адрес набран с ошибкой.")}
          action={
            Number.isInteger(pid) && pid > 0 ? (
              <Button asChild variant="outline">
                <Link to={`/p/${pid}`}>{t("К доске проекта")}</Link>
              </Button>
            ) : undefined
          }
        />
      </Page>
    );
  }

  if (c.chat.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={c.chat.error} title={t("Не удалось загрузить чат")} onRetry={() => void c.chat.refetch()} />
      </Page>
    );
  }

  if (!c.chat.data) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState text={t("Загрузка чата…")} />
      </Page>
    );
  }

  // key: при переходе на другой чат поле ввода и диалоги начинаются заново
  return <ConversationView key={`${pid}:${id}`} pid={pid} id={id} chat={c.chat.data} c={c} draft={draft} />;
}

/** Черновик из состояния перехода (`navigate(url, { state: { draft } })`, «Обсудить в чате»); не строка — нет. */
export function draftOf(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, "draft")) return null;
  const draft = (state as { draft: unknown }).draft;
  return typeof draft === "string" && draft !== "" ? draft : null;
}

/**
 * Черновик для поля ввода, принесённый переходом (SPR-61-WEB-DOC_DISCUSS_CHAT). Состояние истории сразу стираем,
 * чтобы перезагрузка или «Назад/Вперёд» не вернули цитату; сам черновик держим, пока открыт тот же чат.
 * Сообщение не отправляется — только текст в поле.
 */
function useCarriedDraft(chatKey: string): string | null {
  const location = useLocation();
  const navigate = useNavigate();
  const fromState = draftOf(location.state);
  const [kept, setKept] = useState<{ chatKey: string; draft: string } | null>(null);
  // Ушли в другой чат — принесённый черновик относился к прежнему.
  if (kept !== null && kept.chatKey !== chatKey) setKept(null);

  useEffect(() => {
    if (fromState === null) return;
    setKept({ chatKey, draft: fromState });
    navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: null },
    );
  }, [fromState, chatKey, navigate, location.pathname, location.search, location.hash]);

  if (fromState !== null) return fromState;
  return kept !== null && kept.chatKey === chatKey ? kept.draft : null;
}

function ConversationView({
  pid,
  id,
  chat,
  c,
  draft,
}: {
  pid: number;
  id: number;
  chat: ChatView;
  c: ReturnType<typeof useConversation>;
  draft: string | null;
}) {
  const client = useQueryClient();
  const canWrite = useCanWrite(pid);
  const [renaming, setRenaming] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const selection = useChatSelection();
  const feedRef = useRef<HTMLDivElement>(null);
  const links = useChatLinks({ pid, chatId: id });
  const linkCount = links.data?.links.length ?? 0;

  /** Отпустили мышь или клавишу в ленте: текст внутри одного сообщения — в отрывок выделения. */
  const pickText = () => {
    if (!canWrite) return;
    try {
      const x = readExcerpt(feedRef.current);
      if (x) selection.takeText(x);
    } catch {
      // браузер без Selection API — выделяют флажками
    }
  };

  /** Ответ PATCH — в карточку именно того чата, который правили; имя агента и расход перечитает запрос. */
  const putChat = (saved: Chat) => {
    client.setQueryData<ChatView>(qk.chat(pid, saved.id), (old) => (old ? { ...old, ...saved } : old));
    void client.invalidateQueries({ queryKey: qk.chat(pid, saved.id) });
    void client.invalidateQueries({ queryKey: ["chats", pid, "list"] });
  };

  const send = useMutation({
    mutationFn: (text: string) => postChatMessage(pid, id, text),
    onSuccess: (m) => putMessage(client, pid, id, m),
    onError: (e) => notifyError(e, t("Сообщение не отправлено")),
  });

  const stop = useMutation({
    mutationFn: () => stopChatTurn(pid, id),
    onSuccess: (turn: ChatTurnState) => {
      client.setQueryData(qk.chatTurn(pid, turn.chat_id), turn);
      // «Остановить» обрывает и ходы ролей: состояние критики придёт событием, но перечитаем и сами
      void client.invalidateQueries({ queryKey: qk.chatCritique(pid, id) });
    },
    onError: (e) => notifyError(e, t("Не удалось остановить ход")),
  });

  // --- роли чата (SPR-60): справочник и модели нужны только тому, кто может менять роли
  const catalog = useQuery({ queryKey: qk.roles(), queryFn: () => listRoles(), enabled: canWrite });
  const models = useQuery({ queryKey: qk.models(), queryFn: () => listModels(), enabled: canWrite });
  const chatRoles = c.roles.data ?? [];

  /** Ответ на правку роли — в список ролей чата на месте; полный список перечитает chat.changed. */
  const putRole = (saved: ChatRole) =>
    client.setQueryData<ChatRole[]>(qk.chatRoles(pid, id), (old) =>
      old ? (old.some((r) => r.role_key === saved.role_key) ? old.map((r) => (r.role_key === saved.role_key ? saved : r)) : [...old, saved]) : old,
    );

  const addRole = useMutation({
    mutationFn: (key: string) => addChatRole(pid, id, key),
    onSuccess: putRole,
    onError: (e) => notifyError(e, t("Роль не добавлена")),
  });

  const setRoleModel = useMutation({
    mutationFn: ({ key, model }: { key: string; model: string | null }) => updateChatRole(pid, id, key, model),
    onSuccess: putRole,
    onError: (e) => notifyError(e, t("Модель роли не сменилась")),
  });

  const removeRole = useMutation({
    mutationFn: (key: string) => removeChatRole(pid, id, key).then(() => key),
    onSuccess: (key) => client.setQueryData<ChatRole[]>(qk.chatRoles(pid, id), (old) => old?.filter((r) => r.role_key !== key)),
    onError: (e) => notifyError(e, t("Роль не убрана")),
  });

  const critique = useMutation({
    mutationFn: () => startCritique(pid, id),
    onSuccess: (s: ChatCritiqueState) => client.setQueryData(qk.chatCritique(pid, s.chat_id), s),
    onError: (e) => notifyError(e, t("Критика ролей не запустилась")),
  });

  const writing = useMemo(() => (c.critique.data?.running ?? []).map((r) => r.role_key), [c.critique.data]);
  /** Подписи ролей в ленте: названия из справочника и ролей чата (роль могли убрать из чата после ответа). */
  const roleLabels = useMemo(() => {
    const out: Record<string, string> = {};
    for (const r of catalog.data ?? []) out[r.key] = r.title;
    for (const r of c.roles.data ?? []) out[r.role_key] = r.title;
    return out;
  }, [catalog.data, c.roles.data]);

  const setAgent = useMutation({
    mutationFn: (agentId: number) => updateChat(pid, id, { agent_id: agentId }),
    onSuccess: putChat,
    onError: (e) => notifyError(e, t("Модель не сменилась")),
  });

  const rename = useMutation({
    mutationFn: (title: string) => updateChat(pid, id, { title }),
    onSuccess: (saved) => {
      putChat(saved);
      setRenaming(false);
    },
  });

  const archive = useMutation({
    mutationFn: (archived: boolean) => updateChat(pid, id, { archived }),
    onSuccess: putChat,
    onError: (e) => notifyError(e, t("Не удалось изменить архив")),
  });

  const running = c.turn.data?.state === "running";
  const critiqueRunning = writing.length > 0;
  const rolesBusy = addRole.isPending || setRoleModel.isPending || removeRole.isPending;
  const agentList = c.agents.data ?? [];
  const agentId = chat.agent_id ?? c.settings.data?.main_agent_id ?? null;
  const answering = agentList.find((a) => a.id === agentId);
  const authorLabel = answering
    ? formatAgentOption(answering)
    : chat.agent_name
      ? [chat.agent_name, chat.model].filter(Boolean).join(" · ")
      : undefined;
  const busyPatch = archive.isPending || rename.isPending;

  const menu = canWrite ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("Действия с чатом")}
          title={t("Действия с чатом")}
          disabled={busyPatch}
          aria-busy={archive.isPending || undefined}
          className="text-muted-foreground"
        >
          <MoreHorizontalIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => setRenaming(true)}>
          <PencilIcon aria-hidden="true" />
          {t("Переименовать")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => archive.mutate(!chat.archived)}>
          {chat.archived ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />}
          {chat.archived ? t("Из архива") : t("В архив")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const readOnly = chat.read_only === true;
  const sourceMatch = readOnly ? /^idea:([1-9]\d{0,14})$/.exec(chat.source ?? "") : null;
  const sourceId = sourceMatch ? Number(sourceMatch[1]) : null;
  const hasTotal = typeof chat.spent_total_usd === "number";
  const stageIndex = chat.stage !== undefined ? STAGES.findIndex((s) => s.key === chat.stage) : -1;

  const meta = (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {menu}
      {stageIndex >= 0 ? (
        <ol data-part="chat-stage" aria-label={t("Этап чата")} className="flex items-center gap-1">
          {STAGES.map((s, i) => (
            <li
              key={s.key}
              data-stage={s.key}
              aria-current={i === stageIndex ? "step" : undefined}
              className={i === stageIndex ? "rounded-full bg-primary px-2 py-0.5 font-medium text-primary-foreground" : "px-1"}
            >
              {s.label}
              {i < STAGES.length - 1 ? <span aria-hidden="true"> →</span> : null}
            </li>
          ))}
        </ol>
      ) : null}
      {stageIndex >= 0 || chat.total !== undefined ? (
        <span data-part="chat-merged">
          {t("влито {merged} из {total}", { merged: chat.merged ?? 0, total: chat.total ?? 0 })}
        </span>
      ) : null}
      {hasTotal ? (
        <span
          data-part="spent"
          title={t("чат {chat} + задачи {tasks}", {
            chat: money(chat.spent_usd),
            tasks: money(Math.max(0, (chat.spent_total_usd ?? 0) - chat.spent_usd)),
          })}
        >
          {t("{amount} всего", { amount: money(chat.spent_total_usd ?? 0) })}
        </span>
      ) : (
        <span data-part="spent" title={t("Расход чата")}>
          {money(chat.spent_usd)}
        </span>
      )}
      {chat.archived ? <span className="rounded-full border border-border px-2 py-0.5">{t("в архиве")}</span> : null}
    </span>
  );

  const actions = (
    <>
      {canWrite && !readOnly && !selection.active ? (
        <Button type="button" variant="ghost" size="sm" onClick={selection.start} title={t("Отметить сообщения, чтобы сделать из них задачу или план")}>
          <ListChecksIcon aria-hidden="true" />
          {t("Выделить")}
        </Button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="lg:hidden"
        aria-haspopup="dialog"
        aria-expanded={tasksOpen}
        onClick={() => setTasksOpen(true)}
      >
        <PanelRightIcon aria-hidden="true" />
        {t("Задачи чата")}
        {linkCount > 0 ? ` · ${linkCount}` : ""}
      </Button>
    </>
  );

  return (
    <Page
      fill
      header={
        <PageHeader
          object={chat.title}
          meta={meta}
          actions={actions}
          {...(canWrite ? { onTitleClick: { hint: t("переименовать"), run: () => setRenaming(true) } } : {})}
        />
      }
      className="gap-0 p-0 md:p-0 md:px-0 md:py-0">
      <div className="flex min-h-0 w-full flex-1">
      <div
        ref={feedRef}
        className="mx-auto flex min-h-0 w-full max-w-3xl min-w-0 flex-1 flex-col"
        onMouseUp={pickText}
        onKeyUp={(e) => {
          if (e.shiftKey || e.key.startsWith("Arrow")) pickText();
        }}
      >
        <ChatRoles
          roles={chatRoles}
          loading={c.roles.isPending}
          error={c.roles.isError ? c.roles.error : undefined}
          onRetry={() => void c.roles.refetch()}
          catalog={catalog.data}
          catalogLoading={catalog.isPending}
          catalogError={catalog.isError ? catalog.error : undefined}
          models={models.data}
          writing={writing}
          editable={canWrite && !chat.archived && !readOnly}
          busy={rolesBusy}
          starting={critique.isPending}
          onAdd={(key) => addRole.mutate(key)}
          onModelChange={(key, model) => setRoleModel.mutate({ key, model })}
          onRemove={(key) => removeRole.mutate(key)}
          onCritique={() => critique.mutate()}
        />
        <ChatFeed
          selectable={canWrite && !readOnly && selection.active}
          selectedIds={selection.ids}
          onToggleSelect={selection.toggle}
          messages={c.messages}
          agents={agentList}
          roleLabels={roleLabels}
          loading={c.feed.isPending}
          error={c.feed.isError ? c.feed.error : undefined}
          onRetry={() => void c.feed.refetch()}
          hasMore={c.feed.hasNextPage}
          loadingEarlier={c.feed.isFetchingNextPage}
          onLoadEarlier={() => void c.feed.fetchNextPage()}
          emptyDescription={canWrite ? t("Напишите сообщение ниже — ответит основная модель проекта.") : t("В этом чате ещё не писали.")}
          footer={
            c.turn.data && (running || c.turn.data.queued > 0) ? (
              <TurnProgress turn={c.turn.data} steps={c.steps} text={c.text} authorLabel={authorLabel} />
            ) : undefined
          }
        />
        {canWrite && !readOnly ? <ChatSelectionBar pid={pid} chatId={id} selection={selection} /> : null}
        {readOnly ? (
          <p data-part="chat-read-only" className="border-t border-border px-4 py-3 text-center text-sm text-muted-foreground">
            {t("Перенесено из «Идей» — только для чтения")}
            {sourceId !== null ? (
              <>
                {" · "}
                <Link data-part="idea-source-link" className="underline" to={`/p/${pid}/idea-source/${sourceId}`}>
                  {t("Исходная идея")}
                </Link>
              </>
            ) : null}
          </p>
        ) : (
        <ChatComposer
          // принесённый черновик — новое поле с ним; тот же черновик (после стирания состояния) поле не пересоздаёт
          key={draft === null ? "composer" : `draft:${draft}`}
          {...(draft !== null && canWrite && !chat.archived ? { defaultValue: draft } : {})}
          onSend={(text) => send.mutateAsync(text).then(() => true)}
          sending={send.isPending}
          running={running || critiqueRunning}
          onStop={() => stop.mutate()}
          roles={chatRoles}
          stopping={stop.isPending}
          agents={agentList}
          agentId={agentId}
          onAgentChange={canWrite ? (next) => next !== agentId && setAgent.mutate(next) : undefined}
          agentSelectDisabled={setAgent.isPending}
          disabled={chat.archived || !canWrite}
          disabledHint={chat.archived ? t("Чат в архиве — верните его из архива, чтобы писать") : t("Только чтение")}
        />
        )}
      </div>
      <aside data-part="chat-tasks-aside" className="hidden w-72 shrink-0 border-l border-border lg:flex lg:flex-col">
        <ChatTasksPanel pid={pid} chatId={id} className="flex-1" />
      </aside>
      </div>

      <Sheet open={tasksOpen} onOpenChange={setTasksOpen}>
        <SheetContent side="right" className="gap-0 p-0 lg:hidden">
          <SheetTitle className="sr-only">{t("Задачи чата")}</SheetTitle>
          <SheetDescription className="sr-only">{t("Задачи и планы, созданные из этого чата")}</SheetDescription>
          <ChatTasksPanel pid={pid} chatId={id} className="flex-1 pt-6" onOpenTask={() => setTasksOpen(false)} />
        </SheetContent>
      </Sheet>

      <PromptDialog
        open={renaming}
        title={t("Переименовать чат")}
        label={t("Новое название (сейчас «{title}»)", { title: chat.title })}
        required
        confirmLabel={t("Сохранить")}
        busy={rename.isPending}
        error={rename.error ?? undefined}
        onConfirm={(title) => rename.mutate(title)}
        onClose={() => {
          setRenaming(false);
          rename.reset();
        }}
      />
    </Page>
  );
}
