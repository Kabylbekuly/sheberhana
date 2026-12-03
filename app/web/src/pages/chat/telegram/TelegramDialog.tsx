import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SendIcon } from "lucide-react";
import type { RoomTelegramLinkCode, RoomTelegramStatus } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmDialog, ErrorState, InlineError, LoadingState } from "@/components/app";
import { getRoomTelegram, linkRoomTelegram, roomTelegramKeys, unlinkRoomTelegram } from "../../../api/room-telegram.ts";
import { CommandCode, secondsLeft } from "./CommandCode.tsx";

/** Как часто перечитывать состояние, пока выдан код и группа ещё не связана. */
export const TELEGRAM_LINK_POLL_MS = 3000;

/** Настройка бота — блок «Telegram» на странице уведомлений. */
export const TELEGRAM_SETTINGS_URL = "/notifications#telegram";

/** Окна чата не шире экрана телефона и прокручиваются, если не влезают по высоте. */
export const PHONE_SAFE_DIALOG = "max-h-[calc(100dvh-2rem)] overflow-y-auto";

const at = (bot: string | null) => (bot ? `@${bot}` : "бота sheberhana");

function Step({ n, title, children }: { n: number; title: ReactNode; children?: ReactNode }) {
  return (
    <li data-part="link-step" className="flex min-w-0 flex-col gap-1">
      <span className="font-medium">
        {n}. {title}
      </span>
      {children ? <div className="min-w-0 text-sm text-muted-foreground">{children}</div> : null}
    </li>
  );
}

/** Бот не настроен у владельца: связать группу нечем — ссылка на «Уведомления → Telegram». */
function NoBot() {
  return (
    <div data-part="telegram-no-bot" className="flex flex-col gap-2 text-sm">
      <p className="m-0">Бот Telegram ещё не настроен — без него группу не связать.</p>
      <p className="m-0">
        Сохраните токен бота в <Link to={TELEGRAM_SETTINGS_URL}>Уведомления → Telegram</Link>, затем вернитесь сюда.
      </p>
    </div>
  );
}

/** Группа связана: название, форум ли, бот ли администратор (с подсказкой, что исправить), «Отвязать». */
function Linked({ status, onUnlink }: { status: RoomTelegramStatus; onUnlink: () => void }) {
  return (
    <div data-part="telegram-linked" className="flex min-w-0 flex-col gap-3 text-sm">
      <p className="m-0 [overflow-wrap:anywhere]">
        Связана с группой <strong>«{status.title ?? "без названия"}»</strong>
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        <li data-part="telegram-forum" className="flex flex-col gap-0.5">
          <span>
            Темы (форум): <Badge variant={status.is_forum ? "secondary" : "outline"}>{status.is_forum ? "включены" : "выключены"}</Badge>
          </span>
          {status.is_forum ? null : (
            <span className="text-xs text-muted-foreground">
              Рекомендуется включить «Темы» в настройках группы — тогда каждое обращение и обсуждение станет отдельной темой Telegram.
            </span>
          )}
        </li>
        <li data-part="telegram-admin" className="flex flex-col gap-0.5">
          <span>
            Бот {at(status.bot)}:{" "}
            {status.bot_admin === true ? (
              <Badge variant="secondary">администратор</Badge>
            ) : status.bot_admin === false ? (
              <Badge variant="destructive">не администратор</Badge>
            ) : (
              <Badge variant="outline">не проверить</Badge>
            )}
          </span>
          {status.bot_admin === false ? (
            <span className="text-xs text-muted-foreground">
              Сделайте бота администратором группы — иначе Telegram не отдаёт ему сообщения участников.
            </span>
          ) : null}
          {status.error ? <span className="text-xs text-destructive [overflow-wrap:anywhere]">Telegram: {status.error}</span> : null}
        </li>
      </ul>
      <div>
        <Button variant="outline" size="sm" onClick={onUnlink}>
          Отвязать
        </Button>
      </div>
    </div>
  );
}

/** Группа не связана: шаги — бот администратором, «Темы», `/link <код>` с кнопкой «Скопировать» и таймером. */
function Steps({ pid, status, code, onCode }: { pid: number; status: RoomTelegramStatus; code: RoomTelegramLinkCode | null; onCode: (c: RoomTelegramLinkCode) => void }) {
  const issue = useMutation({ mutationFn: () => linkRoomTelegram(pid), onSuccess: onCode });
  const bot = code?.bot ?? status.bot;
  return (
    <ol data-part="telegram-steps" className="m-0 flex list-none flex-col gap-3 p-0 text-sm">
      <Step n={1} title={<>Добавьте {at(bot)} в группу администратором</>}>
        Без прав администратора Telegram не отдаёт боту сообщения участников.
      </Step>
      <Step n={2} title="Включите «Темы» в настройках группы (рекомендуется)">
        Тогда каждое обращение и обсуждение — отдельная тема Telegram, общий чат — тема General.
      </Step>
      <Step n={3} title="Напишите в группе команду с кодом">
        <div className="flex min-w-0 flex-col gap-2 pt-1">
          {code ? <CommandCode command={code.command} expires={code.expires} label="Команда для группы" /> : null}
          <div>
            <Button
              size="sm"
              variant={code ? "outline" : "default"}
              disabled={issue.isPending}
              aria-busy={issue.isPending || undefined}
              onClick={() => issue.mutate()}
            >
              {code ? "Получить новый код" : "Получить код"}
            </Button>
          </div>
          {code && secondsLeft(code.expires) > 0 ? <span className="text-xs">Ждём команду в группе…</span> : null}
          <InlineError error={issue.error} title="Код не выдан" />
        </div>
      </Step>
    </ol>
  );
}

/**
 * Окно «Связать с Telegram»: бот не настроен — ссылка на настройки; группа связана — состояние и «Отвязать»
 * с подтверждением; иначе — шаги и код `/link`. Пока код выдан, состояние перечитывается — связь видна сразу.
 */
export function TelegramDialog({ pid, onClose }: { pid: number; onClose: () => void }) {
  const client = useQueryClient();
  const [code, setCode] = useState<RoomTelegramLinkCode | null>(null);
  const [confirm, setConfirm] = useState(false);
  const status = useQuery({
    queryKey: roomTelegramKeys.roomTelegram(pid),
    queryFn: () => getRoomTelegram(pid),
    refetchInterval: (q) => (q.state.data && !q.state.data.linked && (code !== null || q.state.data.pending_code) ? TELEGRAM_LINK_POLL_MS : false),
  });
  const unlink = useMutation({
    mutationFn: () => unlinkRoomTelegram(pid),
    onSuccess: (next) => {
      client.setQueryData(roomTelegramKeys.roomTelegram(pid), next);
      setCode(null);
      setConfirm(false);
    },
  });

  let body;
  if (status.isPending) body = <LoadingState />;
  else if (status.isError) body = <ErrorState error={status.error} title="Состояние Telegram не загрузилось" onRetry={() => void status.refetch()} />;
  else if (!status.data.configured) body = <NoBot />;
  else if (status.data.linked) body = <Linked status={status.data} onUnlink={() => setConfirm(true)} />;
  else body = <Steps pid={pid} status={status.data} code={code} onCode={setCode} />;

  return (
    <>
      <Dialog open onOpenChange={(next) => !next && onClose()}>
        <DialogContent data-part="telegram-dialog" className={PHONE_SAFE_DIALOG}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <SendIcon aria-hidden="true" className="size-4" />
              Связать с Telegram
            </DialogTitle>
            <DialogDescription>Группа Telegram станет тем же чатом команды: сообщения и темы — в обе стороны.</DialogDescription>
          </DialogHeader>
          {body}
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Закрыть
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm}
        title="Отвязать группу?"
        text={`Сообщения из «${status.data?.title ?? "группы"}» перестанут попадать в чат проекта, и наоборот. Связать снова можно новым кодом.`}
        confirmLabel="Отвязать"
        danger
        busy={unlink.isPending}
        error={unlink.error}
        onConfirm={() => unlink.mutate()}
        onClose={() => setConfirm(false)}
      />
    </>
  );
}

/** Кнопка в шапке чата: открывает окно связи с Telegram. */
export function TelegramButton({ pid, disabled }: { pid: number; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => setOpen(true)}>
        <SendIcon aria-hidden="true" />
        Связать с Telegram
      </Button>
      {open ? <TelegramDialog pid={pid} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
