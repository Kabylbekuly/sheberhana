import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_TELEGRAM_STATUS, TelegramTokenInputSchema } from "@sheberhana/shared";
import type { NotificationSettings, TelegramPair, TelegramStatus } from "@sheberhana/shared";
import {
  getNotificationSettings,
  pairTelegram,
  qk,
  removeTelegram,
  setTelegramToken,
  testTelegram,
} from "../../api.ts";
import { ago } from "../../format.ts";
import { ConfirmDialog, InlineError, TextField, notifyInfo, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";

/** id блока: на него ведёт подсказка из таблицы правил. */
export const TELEGRAM_BLOCK_ID = "telegram";

/** Как часто перечитывать настройки, пока ждём сообщение боту с кодом. */
export const TELEGRAM_POLL_MS = 2000;

/** Прокрутить к блоку «Telegram» и поставить в него фокус. */
export function goToTelegramBlock() {
  const el = document.getElementById(TELEGRAM_BLOCK_ID);
  if (!el) return;
  el.scrollIntoView?.({ behavior: "smooth", block: "start" });
  el.focus({ preventScroll: true });
}

const waiting = (t: TelegramStatus | undefined) => t !== undefined && t.configured && !t.paired && t.pairing;

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-2" data-slot="telegram-step" data-done={done || undefined}>
      <div className="flex flex-wrap items-center gap-2 font-medium">
        <span>
          {n}. {title}
        </span>
        {done ? <Badge variant="secondary">готово</Badge> : null}
      </div>
      {children}
    </li>
  );
}

/**
 * Подключение Telegram за три шага: токен бота → код привязки → пробное сообщение.
 * Токен живёт только в поле ввода до отправки: сервер его не возвращает, сайт не хранит.
 */
export function TelegramBlock() {
  const client = useQueryClient();
  // тот же ключ, что у страницы: здесь — только опрос, пока ждём привязку чата
  const settings = useQuery({
    queryKey: qk.notificationSettings(),
    queryFn: getNotificationSettings,
    refetchInterval: (q) => (waiting(q.state.data?.telegram) ? TELEGRAM_POLL_MS : false),
  });
  const status = settings.data?.telegram ?? DEFAULT_TELEGRAM_STATUS;

  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState<string | undefined>();
  const [replacing, setReplacing] = useState(false);
  const [pair, setPair] = useState<TelegramPair | null>(null);
  const [removing, setRemoving] = useState(false);

  const put = (next: (old: TelegramStatus) => TelegramStatus) =>
    client.setQueryData<NotificationSettings>(qk.notificationSettings(), (old) =>
      old ? { ...old, telegram: next(old.telegram ?? DEFAULT_TELEGRAM_STATUS) } : old,
    );

  const saveToken = useMutation({
    mutationFn: setTelegramToken,
    onSuccess: (s) => {
      put(() => s);
      setToken("");
      setReplacing(false);
      setPair(null);
      notifyOk("Токен сохранён");
    },
  });
  const getCode = useMutation({
    mutationFn: pairTelegram,
    onSuccess: (p) => {
      setPair(p);
      put((old) => ({ ...old, pairing: true, bot: p.bot ?? old.bot }));
    },
  });
  const test = useMutation({
    mutationFn: testTelegram,
    onSuccess: (s) => {
      put(() => s);
      notifyOk("Пробное сообщение отправлено — проверьте Telegram");
    },
    // сервер записал причину в «последнюю ошибку» — перечитываем состояние
    onError: () => void client.invalidateQueries({ queryKey: qk.notificationSettings() }),
  });
  const remove = useMutation({
    mutationFn: removeTelegram,
    onSuccess: (s) => {
      put(() => s);
      setPair(null);
      setToken("");
      setReplacing(false);
      setRemoving(false);
      saveToken.reset();
      getCode.reset();
      test.reset();
      notifyInfo("Telegram отключён");
    },
  });

  function submitToken(e: FormEvent) {
    e.preventDefault();
    const parsed = TelegramTokenInputSchema.safeParse({ token });
    if (!parsed.success) {
      setTokenError(token.trim() === "" ? "Вставьте токен бота" : "Ожидается токен вида 123456:ABC… от @BotFather");
      return;
    }
    setTokenError(undefined);
    saveToken.mutate(parsed.data.token);
  }

  const showTokenForm = !status.configured || replacing;
  const botName = status.bot ? `@${status.bot}` : "имя неизвестно";
  const state = !status.configured ? "off" : status.paired ? "paired" : status.pairing ? "pairing" : "configured";
  const stateLabel = {
    off: "не подключён",
    configured: "бот сохранён, чат не привязан",
    pairing: "ждём сообщение боту",
    paired: "чат привязан",
  }[state];

  return (
    <Card id={TELEGRAM_BLOCK_ID} tabIndex={-1} role="region" aria-label="Telegram" className="max-w-3xl scroll-mt-4">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Telegram
          <Badge variant={state === "paired" ? "default" : "outline"} data-slot="telegram-state" data-state={state}>
            {stateLabel}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="m-0 text-muted-foreground">
          Бот присылает уведомления по событиям с отмеченным столбцом «Telegram»; на вопрос агента можно ответить прямо
          в чате.
        </p>
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          <Step n={1} title="Токен бота" done={status.configured}>
            {status.configured ? (
              <p className="m-0">
                Бот: <strong>{botName}</strong> — токен сохранён на сервере.{" "}
                {!replacing ? (
                  <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => setReplacing(true)}>
                    Заменить токен
                  </Button>
                ) : null}
              </p>
            ) : null}
            {showTokenForm ? (
              <form className="m-0 flex flex-col gap-2" onSubmit={submitToken} noValidate>
                <TextField
                  label="Токен бота"
                  type="password"
                  autoComplete="off"
                  placeholder="123456:ABC…"
                  hint="Выдаёт @BotFather. Хранится только на сервере: сайт его не запоминает и обратно не показывает."
                  value={token}
                  error={tokenError}
                  disabled={saveToken.isPending}
                  onChange={(e) => setToken(e.target.value)}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={saveToken.isPending} aria-busy={saveToken.isPending || undefined}>
                    {saveToken.isPending ? <Spinner aria-hidden="true" /> : null}
                    Сохранить токен
                  </Button>
                  {replacing ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={saveToken.isPending}
                      onClick={() => {
                        setReplacing(false);
                        setToken("");
                        setTokenError(undefined);
                        saveToken.reset();
                      }}
                    >
                      Отмена
                    </Button>
                  ) : null}
                </div>
                <InlineError error={saveToken.error} />
              </form>
            ) : null}
          </Step>

          <Step n={2} title="Привязка чата" done={status.paired}>
            {!status.configured ? (
              <p className="m-0 text-muted-foreground">Сначала сохраните токен бота.</p>
            ) : status.paired ? (
              <p className="m-0">Чат привязан: бот пишет в него.</p>
            ) : (
              <>
                {pair && status.pairing ? (
                  <div className="flex flex-col gap-1" data-slot="telegram-code">
                    <p className="m-0">
                      Напишите боту {status.bot ? <strong>{botName}</strong> : null}:{" "}
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono">/start {pair.code}</code>
                    </p>
                    {pair.link ? (
                      <p className="m-0">
                        <a href={pair.link} target="_blank" rel="noreferrer">
                          Открыть бота в Telegram
                        </a>{" "}
                        — код подставится сам.
                      </p>
                    ) : null}
                    <p className="m-0 flex items-center gap-2 text-muted-foreground" role="status">
                      <Spinner aria-hidden="true" />
                      Ждём сообщение… Код одноразовый, действует до {pair.expires.slice(11, 16)}.
                    </p>
                  </div>
                ) : pair ? (
                  <p className="m-0 text-destructive">Код больше не действует — получите новый.</p>
                ) : status.pairing ? (
                  <p className="m-0 flex items-center gap-2 text-muted-foreground" role="status">
                    <Spinner aria-hidden="true" />
                    Код уже выдан, ждём сообщение боту. Если код потерян — получите новый.
                  </p>
                ) : (
                  <p className="m-0 text-muted-foreground">
                    Получите код и отправьте его боту — так он узнает, в какой чат писать.
                  </p>
                )}
                <div>
                  <Button
                    type="button"
                    variant={pair || status.pairing ? "outline" : "default"}
                    disabled={getCode.isPending}
                    aria-busy={getCode.isPending || undefined}
                    onClick={() => getCode.mutate()}
                  >
                    {getCode.isPending ? <Spinner aria-hidden="true" /> : null}
                    {pair || status.pairing ? "Получить новый код" : "Получить код"}
                  </Button>
                </div>
                <InlineError error={getCode.error} />
              </>
            )}
          </Step>

          <Step n={3} title="Проверка" done={false}>
            <p className="m-0 text-muted-foreground">
              {status.paired
                ? "Бот пришлёт в чат пробное сообщение."
                : "Станет доступна, когда чат будет привязан."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={!status.paired || test.isPending}
                aria-busy={test.isPending || undefined}
                aria-label="Проверить Telegram"
                onClick={() => test.mutate()}
              >
                {test.isPending ? <Spinner aria-hidden="true" /> : null}
                Проверить
              </Button>
            </div>
            <InlineError error={test.error} />
          </Step>
        </ol>

        {status.last_error ? (
          <p className="m-0 text-destructive" data-slot="telegram-last-error">
            Последняя ошибка отправки{status.last_error_at ? ` (${ago(status.last_error_at)})` : ""}: {status.last_error}
          </p>
        ) : null}

        {status.configured ? (
          <div>
            <Button type="button" variant="ghost" className="text-destructive" onClick={() => setRemoving(true)}>
              Отключить
            </Button>
          </div>
        ) : null}
      </CardContent>
      <ConfirmDialog
        open={removing}
        title="Отключить Telegram?"
        text="Токен бота и привязка чата будут удалены с сервера. Отметки в столбце «Telegram» сохранятся, но сообщения уходить перестанут."
        confirmLabel="Отключить"
        danger
        busy={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate()}
        onClose={() => {
          setRemoving(false);
          remove.reset();
        }}
      />
    </Card>
  );
}
