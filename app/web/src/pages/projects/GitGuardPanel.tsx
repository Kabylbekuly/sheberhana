import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GitGuardEntry } from "@sheberhana/shared";
import { acceptGitGuard, getGitGuard, qk } from "../../api.ts";
import { ErrorState, InlineError, LoadingState, notifyOk } from "@/components/app";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { t, tNodes } from "@/i18n";

// Сторож git (server/src/git/guard.ts): перед созданием рабочей копии сервис сверяет опасные ключи настройки
// репозитория (адреса remote, хуки, помощники учётных данных…) с подтверждённым набором. Новый ключ мог подложить
// агент — исполнитель не стартует, задача встаёт на паузу «не удалось создать worktree». Здесь владелец видит,
// что изменилось, и подтверждает, если это его изменение.

function Entries({ items }: { items: GitGuardEntry[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {items.map((e) => (
        <li key={e.hash} className="break-all font-mono text-xs">
          {`${e.key} = ${e.value}`}
        </li>
      ))}
    </ul>
  );
}

/** Раздел «Сторож git» настроек проекта: изменения настройки репозитория и кнопка «Подтвердить». */
export function GitGuardPanel({ pid }: { pid: number }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.gitGuard(pid), queryFn: () => getGitGuard(pid) });
  const accept = useMutation({
    mutationFn: () => acceptGitGuard(pid),
    onSuccess: (next) => {
      client.setQueryData(qk.gitGuard(pid), next);
      // «Ждёт меня» строится из ответа сервиса: пункт уходит после перечитывания
      void client.invalidateQueries({ queryKey: qk.attention() });
      // паузы бывают только у набора, который уже блокировал создание копий; принятие после смены пути их не ставило
      const before = q.data;
      const blocked = before !== undefined && (before.added.length > 0 || before.removed.length > 0);
      notifyOk(
        t("Настройка git подтверждена"),
        blocked ? t("Снимите задачи с паузы — исполнители снова смогут создавать рабочие копии.") : undefined,
      );
    },
  });
  if (q.isPending) return <LoadingState />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const v = q.data;
  const changed = v.added.length > 0 || v.removed.length > 0;
  // pending_accept — смена path: ждёт подтверждения, даже если набор пуст и ничего не добавилось
  const needsLook = changed || v.trusted_auto || v.pending_accept;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        {t(
          "Перед каждой рабочей копией сервис сверяет настройку git репозитория (адреса remote, хуки, помощники учётных данных) с подтверждённой. Новую запись мог подложить агент, поэтому, пока она не подтверждена, исполнители не стартуют.",
        )}
      </p>
      {v.added.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>{t("Появились записи, которых не было")}</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <Entries items={v.added} />
            <span>
              {tNodes(
                "Если это не ваше — удалите запись командой {command} в папке проекта. Если ваше (например, вы сменили адрес {origin}) — подтвердите.",
                {
                  command: <code key="command">{t("git config --unset <ключ>")}</code>,
                  origin: <code key="origin">origin</code>,
                },
              )}
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
      {v.removed.length > 0 ? (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t("Исчезли из настройки:")}</span>
          <Entries items={v.removed} />
        </div>
      ) : null}
      {!changed && v.trusted_auto ? (
        <p className="m-0 text-sm">{t("Набор запомнен сам при первой проверке. Посмотрите его и подтвердите, если всё ваше.")}</p>
      ) : null}
      {!changed && v.pending_accept && !v.trusted_auto ? (
        <p className="m-0 text-sm">{t("Путь проекта изменён. Подтвердите настройку git новой папки, прежде чем исполнители начнут в ней работу.")}</p>
      ) : null}
      {!needsLook ? <p className="m-0 text-sm">{t("Настройка git не менялась с подтверждения.")}</p> : null}
      {v.current.length === 0 && needsLook && !changed ? (
        <p className="m-0 text-sm text-muted-foreground">{t("В новой папке нет опасных ключей настройки git.")}</p>
      ) : null}
      {v.current.length > 0 && !changed ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">{t("Сейчас в настройке: {n}", { n: v.current.length })}</summary>
          <div className="pt-2">
            <Entries items={v.current} />
          </div>
        </details>
      ) : null}
      <InlineError error={accept.error} title={t("Не подтверждено")} />
      {needsLook ? (
        <div>
          <Button type="button" disabled={accept.isPending} aria-busy={accept.isPending || undefined} onClick={() => accept.mutate()}>
            {accept.isPending ? <Spinner aria-hidden="true" /> : null}
            {t("Подтвердить настройку git")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
