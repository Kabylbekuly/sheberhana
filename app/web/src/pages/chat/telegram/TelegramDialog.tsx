import { t, tNodes } from "@/i18n";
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

const at = (bot: string | null) => (bot ? `@${bot}` : t("бота sheberhana"));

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
      <p className="m-0">{t("Бот Telegram ещё не настроен — без него группу не связать.")}</p>
      <p className="m-0">
        {tNodes("Сохраните токен бота в {link}, затем вернитесь сюда.", { link: <Link to={TELEGRAM_SETTINGS_URL}>{t("Уведомления → Telegram")}</Link> })}
      </p>
    </div>
  );
}

/** Группа связана: название, форум ли, бот ли администратор (с подсказкой, что исправить), «Отвязать». */
function Linked({ status, onUnlink }: { status: RoomTelegramStatus; onUnlink: () => void }) {
  return (
    <div data-part="telegram-linked" className="flex min-w-0 flex-col gap-3 text-sm">
      <p className="m-0 [overflow-wrap:anywhere]">
        {tNodes("Связана с группой {group}", { group: <strong>«{status.title ?? t("без названия")}»</strong> })}
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        <li data-part="telegram-forum" className="flex flex-col gap-0.5">
          <span>
            {tNodes("Темы (форум): {state}", { state: <Badge variant={status.is_forum ? "secondary" : "outline"}>{status.is_forum ? t("включены") : t("выключены")}</Badge> })}
          </span>
          {status.is_forum ? null : (
            <span className="text-xs text-muted-foreground">
              {t("Рекомендуется включить «Темы» в настройках группы — тогда каждое обращение и обсуждение станет отдельной темой Telegram.")}
            </span>
          )}
        </li>
        <li data-part="telegram-admin" className="flex flex-col gap-0.5">
          <span>
            {t("Бот {bot}:", { bot: at(status.bot) })}{" "}
            {status.bot_admin === true ? (
              <Badge variant="secondary">{t("администратор")}</Badge>
            ) : status.bot_admin === false ? (
              <Badge variant="destructive">{t("не администратор")}</Badge>
            ) : (
              <Badge variant="outline">{t("не проверить")}</Badge>
            )}
          </span>
          {status.bot_admin === false ? (
            <span className="text-xs text-muted-foreground">
              {t("Сделайте бота администратором группы — иначе Telegram не отдаёт ему сообщения участников.")}
            </span>
          ) : null}
          {status.error ? <span className="text-xs text-destructive [overflow-wrap:anywhere]">Telegram: {status.error}</span> : null}
        </li>
      </ul>
      <div>
        <Button variant="outline" size="sm" onClick={onUnlink}>
          {t("Отвязать")}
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
      <Step n={1} title={t("Добавьте {bot} в группу администратором", { bot: at(bot) })}>
        {t("Без прав администратора Telegram не отдаёт боту сообщения участников.")}
      </Step>
      <Step n={2} title={t("Включите «Темы» в настройках группы (рекомендуется)")}>
        {t("Тогда каждое обращение и обсуждение — отдельная тема Telegram, общий чат — тема General.")}
      </Step>
      <Step n={3} title={t("Напишите в группе команду с кодом")}>
        <div className="flex min-w-0 flex-col gap-2 pt-1">
          {code ? <CommandCode command={code.command} expires={code.expires} label={t("Команда для группы")} /> : null}
          <div>
            <Button
              size="sm"
              variant={code ? "outline" : "default"}
              disabled={issue.isPending}
              aria-busy={issue.isPending || undefined}
              onClick={() => issue.mutate()}
            >
              {code ? t("Получить новый код") : t("Получить код")}
            </Button>
          </div>
          {code && secondsLeft(code.expires) > 0 ? <span className="text-xs">{t("Ждём команду в группе…")}</span> : null}
          <InlineError error={issue.error} title={t("Код не выдан")} />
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
  else if (status.isError) body = <ErrorState error={status.error} title={t("Состояние Telegram не загрузилось")} onRetry={() => void status.refetch()} />;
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
              {t("Связать с Telegram")}
            </DialogTitle>
            <DialogDescription>{t("Группа Telegram станет тем же чатом команды: сообщения и темы — в обе стороны.")}</DialogDescription>
          </DialogHeader>
          {body}
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {t("Закрыть")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm}
        title={t("Отвязать группу?")}
        text={t("Сообщения из «{group}» перестанут попадать в чат проекта, и наоборот. Связать снова можно новым кодом.", { group: status.data?.title ?? t("группы") })}
        confirmLabel={t("Отвязать")}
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
        {t("Связать с Telegram")}
      </Button>
      {open ? <TelegramDialog pid={pid} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
