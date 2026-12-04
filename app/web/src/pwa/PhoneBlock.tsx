import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, QrCodeIcon, SmartphoneIcon } from "lucide-react";
import type { PhonePair, PhoneSession } from "@sheberhana/shared";
import { createPhonePair, listPhoneSessions, qk, revokePhoneSessions } from "../api.ts";
import { ago } from "../format.ts";
import { t, tNodes } from "@/i18n";
import { ConfirmDialog, InlineError, LoadingState, SwitchField, notifyError, notifyInfo, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { disableDevicePush, enableDevicePush, getCurrentPushSubscription, isPushSupported } from "./push.ts";
import { encodeQr, qrSvgPath } from "./qr.ts";

/** Краткое название устройства по User-Agent для списка входов. */
export function describeDevice(ua: string): string {
  const s = ua.trim();
  if (!s) return t("Устройство без подписи");
  const os = /iPhone/i.test(s)
    ? "iPhone"
    : /iPad/i.test(s)
      ? "iPad"
      : /Android/i.test(s)
        ? "Android"
        : /Macintosh|Mac OS/i.test(s)
          ? "macOS"
          : /Windows/i.test(s)
            ? "Windows"
            : /Linux/i.test(s)
              ? "Linux"
              : null;
  const browser = /Edg\//i.test(s)
    ? "Edge"
    : /Firefox\//i.test(s)
      ? "Firefox"
      : /Chrome\/|CriOS\//i.test(s)
        ? "Chrome"
        : /Safari\//i.test(s)
          ? "Safari"
          : null;
  if (os && browser) return `${os} · ${browser}`;
  if (os) return os;
  if (browser) return browser;
  return s.length > 64 ? `${s.slice(0, 64)}…` : s;
}

function CopyLinkButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = () => {
    if (!navigator.clipboard?.writeText) {
      notifyError(t("Буфер обмена недоступен — скопируйте адрес вручную"));
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setDone(true);
        notifyOk(t("Скопировано"));
      },
      () => notifyError(t("Не удалось скопировать — выделите адрес и скопируйте вручную")),
    );
  };
  return (
    <Button type="button" variant="outline" size="sm" onClick={copy}>
      {done ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      {label}
    </Button>
  );
}

function QrView({ pair }: { pair: PhonePair }) {
  const qr = pair.url ? encodeQr(pair.url) : null;
  const quiet = 4;
  const expiresAt = pair.expires.slice(11, 16);

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border bg-muted/40 p-3" data-slot="phone-pair">
      {pair.url ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          {qr ? (
            <div className="w-fit shrink-0 rounded-md border border-border bg-white p-2" data-slot="phone-qr">
              <svg
                role="img"
                aria-label={t("QR-код для входа с телефона")}
                viewBox={`0 0 ${qr.size + quiet * 2} ${qr.size + quiet * 2}`}
                width={192}
                height={192}
                shapeRendering="crispEdges"
                className="block size-48"
              >
                <rect width="100%" height="100%" fill="#ffffff" />
                <path d={qrSvgPath(qr, quiet)} fill="#000000" />
              </svg>
            </div>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <p className="m-0 text-foreground">
              {t("Наведите камеру телефона на QR-код или откройте ссылку в браузере телефона.")}
            </p>
            <code className="block rounded bg-muted px-2 py-1 font-mono text-xs break-all" data-slot="phone-url">
              {pair.url}
            </code>
            <div className="flex flex-wrap items-center gap-2">
              <CopyLinkButton text={pair.url} label={t("Скопировать ссылку")} />
              <span className="text-xs text-muted-foreground">
                {t("Код одноразовый, действует до {time}.", { time: expiresAt })}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2" data-slot="phone-hint">
          <p className="m-0 font-medium text-foreground">{t("Адрес для телефона не определён")}</p>
          {pair.hint ? <p className="m-0 text-muted-foreground break-words">{pair.hint}</p> : null}
          <p className="m-0 text-xs text-muted-foreground">
            {tNodes("Одноразовый код: {code} (действует до {time}).", {
              code: <code className="rounded bg-muted px-1.5 py-0.5 font-mono">{pair.code}</code>,
              time: expiresAt,
            })}
          </p>
        </div>
      )}
    </div>
  );
}

function SessionRow({ session }: { session: PhoneSession }) {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border px-3 py-2 last:border-b-0">
      <span className="min-w-0 font-medium text-foreground break-words" title={session.user_agent || undefined}>
        {describeDevice(session.user_agent)}
      </span>
      <span className="text-xs text-muted-foreground whitespace-nowrap">
        {t("вход {ago}", { ago: ago(session.created) })}
        {session.last_seen ? ` · ${t("был {ago}", { ago: ago(session.last_seen) })}` : ""}
      </span>
    </li>
  );
}

/**
 * Блок «Телефон» в «Настройках» → «Уведомления»:
 * одноразовый QR/ссылка для входа через Tailscale, список активных входов с отзывом и переключатель web push.
 */
export function PhoneBlock() {
  const client = useQueryClient();
  const [pair, setPair] = useState<PhonePair | null>(null);
  const [revoking, setRevoking] = useState(false);

  const supported = isPushSupported();
  const [pushReady, setPushReady] = useState(!supported);
  const [pushOn, setPushOn] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<unknown>(null);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(() =>
    typeof globalThis.Notification === "function" ? globalThis.Notification.permission : "unsupported",
  );

  useEffect(() => {
    if (!supported) {
      setPushReady(true);
      setPushOn(false);
      return;
    }
    let cancelled = false;
    void getCurrentPushSubscription()
      .then((sub) => {
        if (!cancelled) setPushOn(sub !== null);
      })
      .catch(() => {
        if (!cancelled) setPushOn(false);
      })
      .finally(() => {
        if (!cancelled) setPushReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [supported]);

  const sessions = useQuery({
    queryKey: qk.phoneSessions(),
    queryFn: listPhoneSessions,
  });

  const makePair = useMutation({
    mutationFn: createPhonePair,
    onSuccess: (p) => setPair(p),
  });

  const revokeAll = useMutation({
    mutationFn: revokePhoneSessions,
    onSuccess: async (res) => {
      setPair(null);
      setRevoking(false);
      await client.invalidateQueries({ queryKey: qk.phoneSessions() });
      notifyInfo(res.revoked > 0 ? t("Отозвано входов: {n}", { n: res.revoked }) : t("Активных входов не было"));
    },
  });

  async function togglePush(next: boolean) {
    setPushBusy(true);
    setPushError(null);
    try {
      if (next) {
        await enableDevicePush();
        setPushOn(true);
        notifyOk(t("Push на этом устройстве включён"));
      } else {
        await disableDevicePush();
        setPushOn(false);
        notifyInfo(t("Push на этом устройстве отключён"));
      }
    } catch (e) {
      setPushError(e);
    } finally {
      if (typeof globalThis.Notification === "function") setPermission(globalThis.Notification.permission);
      setPushBusy(false);
    }
  }

  const items = sessions.data?.items ?? [];
  const pushDenied = permission === "denied";
  const pushHint = !supported
    ? t("Этот браузер не поддерживает web push. На iPhone сначала добавьте сайт на экран «Домой».")
    : pushDenied
      ? t("Уведомления запрещены в настройках браузера — разрешите их там, чтобы включить push.")
      : !pushReady
        ? t("Проверяем состояние подписки…")
        : pushBusy
          ? t("Обновляем подписку…")
          : t("Приходят на это устройство, даже когда сайт закрыт (по правилам столбцов «Браузер» и «Telegram»).");

  return (
    <Card role="region" aria-label={t("Телефон")} className="max-w-3xl">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <SmartphoneIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("Телефон")}
          {items.length > 0 ? (
            <Badge variant="secondary" data-slot="phone-sessions-count">
              {t("входов: {n}", { n: items.length })}
            </Badge>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <p className="m-0 text-muted-foreground">
          {t(
            "Откройте SHEBERHANA на телефоне по одноразовому QR-коду через Tailscale: можно отвечать на вопросы агентов, вливать задачи и получать push-уведомления.",
          )}
        </p>

        {/* 1. Вход по QR */}
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant={pair ? "outline" : "default"}
              disabled={makePair.isPending}
              aria-busy={makePair.isPending || undefined}
              onClick={() => makePair.mutate()}
            >
              {makePair.isPending ? <Spinner aria-hidden="true" /> : <QrCodeIcon aria-hidden="true" />}
              {pair ? t("Обновить QR для входа") : t("Показать QR для входа")}
            </Button>
            {pair ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => setPair(null)}>
                {t("Скрыть")}
              </Button>
            ) : null}
          </div>
          <InlineError error={makePair.error} />
          {pair ? <QrView pair={pair} /> : null}
        </div>

        {/* 2. Push на этом устройстве */}
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <SwitchField
            label={t("Push на этом устройстве")}
            hint={pushHint}
            checked={pushOn}
            disabled={!supported || !pushReady || pushBusy || (pushDenied && !pushOn)}
            onCheckedChange={(v) => void togglePush(v)}
          />
          <InlineError error={pushError} />
        </div>

        {/* 3. Список входов */}
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-sm font-semibold">{t("Входы с телефона")}</h3>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-destructive"
              disabled={sessions.isPending || items.length === 0 || revokeAll.isPending}
              onClick={() => setRevoking(true)}
            >
              {t("Отозвать все")}
            </Button>
          </div>
          {sessions.isPending ? (
            <LoadingState rows={1} text={t("загружаю входы…")} />
          ) : sessions.isError ? (
            <div className="flex flex-col gap-2">
              <InlineError error={sessions.error} />
              <div>
                <Button type="button" variant="outline" size="sm" onClick={() => void sessions.refetch()}>
                  {t("Повторить")}
                </Button>
              </div>
            </div>
          ) : items.length === 0 ? (
            <p className="m-0 text-muted-foreground">{t("Активных входов с телефона нет.")}</p>
          ) : (
            <ul aria-label={t("Входы с телефона")} className="m-0 list-none rounded-md border border-border p-0">
              {items.map((s) => (
                <SessionRow key={s.id} session={s} />
              ))}
            </ul>
          )}
        </div>
      </CardContent>

      <ConfirmDialog
        open={revoking}
        title={t("Отозвать все входы с телефона?")}
        text={t("Все телефоны будут разлогинены, а выданные неиспользованные коды входа перестанут действовать. Войти снова можно по новому QR-коду.")}
        confirmLabel={t("Отозвать все")}
        danger
        busy={revokeAll.isPending}
        error={revokeAll.error}
        onConfirm={() => revokeAll.mutate()}
        onClose={() => {
          setRevoking(false);
          revokeAll.reset();
        }}
      />
    </Card>
  );
}
