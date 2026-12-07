import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NOTIFICATION_KINDS, NOTIFICATION_KIND_LABEL } from "@sheberhana/shared";
import type { NotificationKind, NotificationRules, NotificationSettings } from "@sheberhana/shared";
import { getNotificationSettings, listProjects, putNotificationSettings, qk } from "../../api.ts";
import {
  CheckboxField,
  Disclosure,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SwitchField,
  TextField,
  notifyInfo,
  notifyOk,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { t, tNodes } from "@/i18n";
import { TELEGRAM_BLOCK_ID, TelegramBlock, goToTelegramBlock, telegramWaiting } from "./telegram.tsx";
import { PERMISSION_LABEL, openUrl, showBrowserNotification, useBrowserPermission, type BrowserPermission } from "./browser.ts";
import { PhoneBlock } from "../../pwa/PhoneBlock.tsx";

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

interface Draft {
  rules: NotificationRules;
  quiet: boolean;
  from: string;
  to: string;
  /** Пусто — все проекты. */
  projects: number[];
}

type Errors = Partial<Record<"from" | "to", string>>;

function toDraft(s: NotificationSettings): Draft {
  return {
    rules: structuredClone(s.rules),
    quiet: s.quiet_hours !== null,
    from: s.quiet_hours?.from ?? "23:00",
    to: s.quiet_hours?.to ?? "08:00",
    projects: [...s.projects],
  };
}

function NotificationsSummary({ settings, permission }: { settings: NotificationSettings; permission: BrowserPermission }) {
  const parts = [
    permission === "granted" ? t("браузер: вкл") : t("браузер: выкл"),
    settings.telegram?.paired === true ? t("Telegram привязан") : t("Telegram не привязан"),
    settings.quiet_hours
      ? t("тихие часы {from}–{to}", { from: settings.quiet_hours.from, to: settings.quiet_hours.to })
      : t("тихие часы выключены"),
    settings.projects.length === 0 ? t("все проекты") : t("проектов: {n}", { n: settings.projects.length }),
  ];
  return (
    <section aria-label={t("Сводка")} data-slot="notifications-summary" className="max-w-3xl">
      <p className="m-0">{parts.join(" · ")}</p>
    </section>
  );
}

function Permission({ permission, request }: { permission: BrowserPermission; request: () => Promise<BrowserPermission> }) {
  const navigate = useNavigate();
  return (
    <Card role="region" aria-label={t("Уведомления браузера")} className="max-w-3xl">
      <CardHeader>
        <CardTitle>{t("Уведомления браузера")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="m-0 text-muted-foreground">
          {t("Приходят, только когда вкладка SHEBERHANA свёрнута или скрыта, и только для событий с отмеченным столбцом «Браузер».")}
        </p>
        <p className="m-0" data-slot="browser-permission" data-permission={permission}>
          {tNodes("Сейчас в этом браузере: {state}", { state: <strong>{PERMISSION_LABEL[permission]}</strong> })}
          {permission === "denied" ? t(" — разрешить можно в настройках сайта в браузере.") : null}
        </p>
        <div className="flex flex-wrap gap-2">
          {permission === "default" ? (
            <Button type="button" onClick={() => void request()}>
              {t("Разрешить уведомления браузера")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={permission !== "granted"}
            onClick={() => {
              const shown = showBrowserNotification(
                { kind: "ready_to_accept", title: t("SHEBERHANA: проверка уведомлений"), text: t("Так будет выглядеть уведомление"), url: "/notifications/all" },
                (url) => openUrl(url, (to) => void navigate(to)),
              );
              if (shown) notifyInfo(t("Тестовое уведомление отправлено"));
            }}
          >
            {t("Проверить")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function RulesTable({
  rules,
  disabled,
  telegramReady,
  onChange,
}: {
  rules: NotificationRules;
  disabled: boolean;
  /** Чат Telegram привязан: без него столбец недоступен. */
  telegramReady: boolean;
  onChange: (kind: NotificationKind, channel: "browser" | "telegram", on: boolean) => void;
}) {
  return (
    <Card role="region" aria-label={t("Куда слать")} className="max-w-3xl">
      <CardHeader>
        <CardTitle>{t("Куда слать")}</CardTitle>
      </CardHeader>
      <CardContent>
        <Table aria-label={t("Виды событий и каналы")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Событие")}</TableHead>
              <TableHead>{t("В приложении")}</TableHead>
              <TableHead>{t("Браузер")}</TableHead>
              <TableHead>
                Telegram
                {telegramReady ? null : (
                  <span className="block text-xs font-normal text-muted-foreground" data-slot="telegram-hint">
                    {tNodes("чат не привязан — {link}", {
                      link: (
                        <a
                          href={`#${TELEGRAM_BLOCK_ID}`}
                          onClick={(e) => {
                            e.preventDefault();
                            goToTelegramBlock();
                          }}
                        >
                          {t("подключить")}
                        </a>
                      ),
                    })}
                  </span>
                )}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {NOTIFICATION_KINDS.map((kind) => {
              const label = t(NOTIFICATION_KIND_LABEL[kind]);
              return (
                <TableRow key={kind}>
                  <TableCell>{label}</TableCell>
                  <TableCell>
                    <Checkbox checked disabled aria-label={t("{label}: в приложении (всегда)", { label })} />
                  </TableCell>
                  <TableCell>
                    <Checkbox
                      checked={rules[kind].browser}
                      disabled={disabled}
                      aria-label={t("{label}: браузер", { label })}
                      onCheckedChange={(v) => onChange(kind, "browser", v === true)}
                    />
                  </TableCell>
                  <TableCell>
                    <Checkbox
                      checked={rules[kind].telegram}
                      disabled={disabled || !telegramReady}
                      aria-label={t("{label}: Telegram", { label })}
                      onCheckedChange={(v) => onChange(kind, "telegram", v === true)}
                    />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <p className="m-0 mt-2 text-xs text-muted-foreground">
          {t("Лента в приложении получает все события.")}
          {telegramReady
            ? t(" В Telegram уходят события с отмеченным столбцом.")
            : t(" Столбец «Telegram» откроется, когда в блоке «Telegram» выше будет привязан чат.")}
        </p>
      </CardContent>
    </Card>
  );
}

/** Список проектов грузится только при монтировании — то есть при раскрытии «Проектов». */
function ProjectsSection({
  selected,
  busy,
  onToggle,
  onAll,
}: {
  selected: number[];
  busy: boolean;
  onToggle: (id: number, on: boolean) => void;
  onAll: () => void;
}) {
  const query = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  /** `undefined` — грузится, `null` — не загрузился. */
  const projects = query.isError ? null : query.data;
  return (
    <Card role="region" aria-label={t("Проекты")} className="max-w-3xl">
      <CardHeader>
        <CardTitle>{t("Проекты")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <p className="m-0 text-muted-foreground">
          {selected.length === 0
            ? t("Уведомления приходят по всем проектам. Отметьте проекты, чтобы получать только по ним.")
            : t("Уведомления приходят только по отмеченным проектам.")}
        </p>
        {projects === null ? (
          <p className="m-0 text-destructive">{t("Не удалось загрузить список проектов.")}</p>
        ) : projects === undefined ? (
          <LoadingState rows={2} />
        ) : projects.length === 0 ? (
          <p className="m-0 text-muted-foreground">{t("Проектов пока нет.")}</p>
        ) : (
          projects.map((p) => (
            <CheckboxField
              key={p.id}
              label={p.name}
              checked={selected.includes(p.id)}
              disabled={busy}
              onCheckedChange={(on) => onToggle(p.id, on)}
            />
          ))
        )}
        {selected.length > 0 ? (
          <div>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onAll}>
              {t("Все проекты")}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Form({ initial, telegramReady }: { initial: NotificationSettings; telegramReady: boolean }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => toDraft(initial));
  const [errors, setErrors] = useState<Errors>({});

  const save = useMutation({
    mutationFn: putNotificationSettings,
    onSuccess: (saved) => {
      client.setQueryData(qk.notificationSettings(), saved);
      setDraft(toDraft(saved));
      notifyOk(t("Сохранено"));
    },
  });
  const busy = save.isPending;

  function submit(e: FormEvent) {
    e.preventDefault();
    const errs: Errors = {};
    if (draft.quiet) {
      if (!TIME.test(draft.from.trim())) errs.from = t("Время в виде ЧЧ:ММ");
      if (!TIME.test(draft.to.trim())) errs.to = t("Время в виде ЧЧ:ММ");
    }
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    save.mutate({
      rules: draft.rules,
      quiet_hours: draft.quiet ? { from: draft.from.trim(), to: draft.to.trim() } : null,
      projects: draft.projects,
    });
  }

  const toggleProject = (id: number, on: boolean) =>
    setDraft((d) => ({ ...d, projects: on ? [...d.projects, id].sort((a, b) => a - b) : d.projects.filter((p) => p !== id) }));

  return (
    <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
      <RulesTable
        rules={draft.rules}
        disabled={busy}
        telegramReady={telegramReady}
        onChange={(kind, channel, on) =>
          setDraft((d) => ({ ...d, rules: { ...d.rules, [kind]: { ...d.rules[kind], [channel]: on } } }))
        }
      />
      <Card role="region" aria-label={t("Тихие часы")} className="max-w-3xl">
        <CardHeader>
          <CardTitle>{t("Тихие часы")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <SwitchField
            label={t("Молчать в тихие часы")}
            hint={t("Браузер и Telegram молчат; лента в приложении пополняется как обычно. Можно через полночь: 23:00–08:00.")}
            checked={draft.quiet}
            disabled={busy}
            onCheckedChange={(quiet) => setDraft((d) => ({ ...d, quiet }))}
          />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-[repeat(2,160px)]">
            <TextField
              label={t("С")}
              placeholder={t("ЧЧ:ММ")}
              value={draft.from}
              error={errors.from}
              disabled={busy || !draft.quiet}
              onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
            />
            <TextField
              label={t("До")}
              placeholder={t("ЧЧ:ММ")}
              value={draft.to}
              error={errors.to}
              disabled={busy || !draft.quiet}
              onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
            />
          </div>
        </CardContent>
      </Card>
      <Disclosure
        title={t("Проекты")}
        summary={draft.projects.length === 0 ? t("все проекты") : t("проектов: {n}", { n: draft.projects.length })}
        contentClassName="pt-2"
      >
        <ProjectsSection
          selected={draft.projects}
          busy={busy}
          onToggle={toggleProject}
          onAll={() => setDraft((d) => ({ ...d, projects: [] }))}
        />
      </Disclosure>
      <InlineError error={save.error} />
      <div>
        <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
          {busy ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить")}
        </Button>
      </div>
    </form>
  );
}

export function NotificationSettingsPage() {
  const settings = useQuery({ queryKey: qk.notificationSettings(), queryFn: getNotificationSettings });
  // разрешение одно на страницу: сводка и карточка браузера показывают одно состояние
  const { permission, request } = useBrowserPermission();

  return (
    <Page header={<PageHeader />}>
      {settings.data ? <NotificationsSummary settings={settings.data} permission={permission} /> : null}
      <p className="m-0 max-w-3xl text-muted-foreground">
        {tNodes("Какие события куда слать и когда молчать. Все уведомления — в колокольчике в шапке и на странице {link}.", {
          link: <Link to="/notifications/all">{t("«Все уведомления»")}</Link>,
        })}
      </p>
      <Permission permission={permission} request={request} />
      {settings.data ? (
        // данные уже есть — сбой фонового опроса (ждём привязку Telegram) форму не прячет
        <>
          <Disclosure title={t("Телефон")} contentClassName="pt-2">
            <PhoneBlock />
          </Disclosure>
          <div data-slot="telegram-disclosure">
            <Disclosure title="Telegram" defaultOpen={telegramWaiting(settings.data.telegram)} contentClassName="pt-2">
              <TelegramBlock />
            </Disclosure>
          </div>
          <Form initial={settings.data} telegramReady={settings.data.telegram?.paired === true} />
        </>
      ) : settings.error ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <LoadingState />
      )}
    </Page>
  );
}
