import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GitGuardEntry } from "@sheberhana/shared";
import { acceptGitGuard, getGitGuard, qk } from "../../api.ts";
import { ErrorState, InlineError, LoadingState, notifyOk } from "@/components/app";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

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
      notifyOk("Настройка git подтверждена", "Снимите задачи с паузы — исполнители снова смогут создавать рабочие копии.");
    },
  });
  if (q.isPending) return <LoadingState />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const v = q.data;
  const changed = v.added.length > 0 || v.removed.length > 0;
  const needsLook = changed || v.trusted_auto;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        Перед каждой рабочей копией сервис сверяет настройку git репозитория (адреса remote, хуки, помощники учётных данных) с
        подтверждённой. Новую запись мог подложить агент, поэтому, пока она не подтверждена, исполнители не стартуют.
      </p>
      {v.added.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>Появились записи, которых не было</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <Entries items={v.added} />
            <span>
              Если это не ваше — удалите запись командой <code>git config --unset &lt;ключ&gt;</code> в папке проекта. Если ваше (например,
              вы сменили адрес <code>origin</code>) — подтвердите.
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
      {v.removed.length > 0 ? (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">Исчезли из настройки:</span>
          <Entries items={v.removed} />
        </div>
      ) : null}
      {!changed && v.trusted_auto ? (
        <p className="m-0 text-sm">Набор запомнен сам при первой проверке. Посмотрите его и подтвердите, если всё ваше.</p>
      ) : null}
      {!needsLook ? <p className="m-0 text-sm">Настройка git не менялась с подтверждения.</p> : null}
      {v.current.length > 0 && !changed ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">{`Сейчас в настройке: ${v.current.length}`}</summary>
          <div className="pt-2">
            <Entries items={v.current} />
          </div>
        </details>
      ) : null}
      <InlineError error={accept.error} title="Не подтверждено" />
      {needsLook ? (
        <div>
          <Button type="button" disabled={accept.isPending} aria-busy={accept.isPending || undefined} onClick={() => accept.mutate()}>
            {accept.isPending ? <Spinner aria-hidden="true" /> : null}
            Подтвердить настройку git
          </Button>
        </div>
      ) : null}
    </div>
  );
}
