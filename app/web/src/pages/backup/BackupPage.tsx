import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackupStatus, OffsiteKind } from "@sheberhana/shared";
import { CheckCircle2Icon, TriangleAlertIcon } from "lucide-react";
import { getBackup, qk, runBackup, updateBackup } from "../../api.ts";
import {
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SwitchField,
  TextField,
  notifyOk,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Spinner } from "@/components/ui/spinner";

const KIND_LABEL: Record<OffsiteKind, string> = { none: "Только на этом Mac", folder: "Папка", git: "Git-репозиторий" };

const size = (n: number) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} КБ` : `${(n / 1024 / 1024).toFixed(1)} МБ`);

interface Draft {
  kind: OffsiteKind;
  folder: string;
  repo: string;
  keep: string;
  encrypt: boolean;
}

const toDraft = (s: BackupStatus["settings"]): Draft => ({
  kind: s.kind,
  folder: s.folder,
  repo: s.repo,
  keep: String(s.keep),
  encrypt: s.encrypt,
});

/** «Резервная копия»: суточные копии на этом Mac и отправка наружу — в папку (облако, диск) или в git. */
export function BackupPage() {
  const q = useQuery({ queryKey: qk.backup(), queryFn: getBackup });
  const shell = (body: ReactNode) => <Page header={<PageHeader />}>{body}</Page>;
  if (q.isError) return shell(<ErrorState error={q.error} onRetry={() => void q.refetch()} />);
  if (!q.data) return shell(<LoadingState />);
  return <BackupForm status={q.data} />;
}

function BackupForm({ status }: { status: BackupStatus }) {
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(() => toDraft(status.settings));
  useEffect(() => setD(toDraft(status.settings)), [status.settings]);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));

  const keep = Number(d.keep);
  const keepError = /^\d+$/.test(d.keep.trim()) && keep >= 1 && keep <= 365 ? undefined : "Целое число от 1 до 365";
  const folderError = d.kind === "folder" && !d.folder.trim().startsWith("/") ? "Полный путь, начиная с /" : undefined;
  const repoError =
    d.kind === "git" && !/^(https:\/\/|git@|ssh:\/\/)\S+$/.test(d.repo.trim()) ? "Адрес вида https://github.com/… или git@…" : undefined;

  const save = useMutation({
    mutationFn: () =>
      updateBackup({ kind: d.kind, folder: d.folder.trim(), repo: d.repo.trim(), keep, encrypt: d.encrypt }),
    onSuccess: (s) => {
      qc.setQueryData(qk.backup(), s);
      notifyOk("Настройка копии сохранена");
    },
  });
  const run = useMutation({
    mutationFn: runBackup,
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: qk.backup() });
      if (r.ok) notifyOk("Копия отправлена", r.file);
    },
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (keepError || folderError || repoError) return;
    save.mutate();
  }

  const last = status.last;
  const saved = status.settings.kind !== "none";
  return (
    <Page header={<PageHeader />}>
      <form className="m-0 flex max-w-3xl flex-col gap-4" onSubmit={onSubmit} noValidate>
        <Card role="region" aria-label="Копия наружу">
          <CardHeader>
            <CardTitle>Копия вне этого Mac</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="m-0 text-muted-foreground">
              Раз в сутки сервис отправляет свежую копию базы (задачи, журналы, расход, база знаний) туда, где она
              переживёт поломку диска.
            </p>
            <ToggleGroup
              type="single"
              variant="outline"
              value={d.kind}
              onValueChange={(v) => v && set({ kind: v as OffsiteKind })}
              aria-label="Куда отправлять"
            >
              {(Object.keys(KIND_LABEL) as OffsiteKind[]).map((k) => (
                <ToggleGroupItem key={k} value={k} className="px-3">
                  {KIND_LABEL[k]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {d.kind === "folder" ? (
              <>
                <TextField
                  label="Папка"
                  placeholder="/Users/вы/Library/Mobile Documents/com~apple~CloudDocs/sheberhana-backups"
                  hint="iCloud Drive, Google Drive, Dropbox или внешний диск: их программы сами отправят файлы в облако. Папка должна уже существовать."
                  value={d.folder}
                  error={folderError}
                  onChange={(e) => set({ folder: e.target.value })}
                />
                <SwitchField
                  label="Шифровать"
                  checked={d.encrypt}
                  hint="Копию прочитать только с ключом шифрования (см. ниже). Выключено — обычный файл базы."
                  onCheckedChange={(v) => set({ encrypt: v })}
                />
              </>
            ) : null}
            {d.kind === "git" ? (
              <TextField
                label="Репозиторий"
                placeholder="https://github.com/вы/sheberhana-backup.git"
                hint="Отдельный приватный репозиторий — не репозиторий кода. Копия всегда зашифрована; в репозитории один коммит с последними копиями. Доступ — тот же, что у git на этом Mac (без пароля)."
                value={d.repo}
                error={repoError}
                onChange={(e) => set({ repo: e.target.value })}
              />
            ) : null}
            {d.kind !== "none" ? (
              <TextField label="Хранить копий" value={d.keep} error={keepError} onChange={(e) => set({ keep: e.target.value })} />
            ) : null}
            {save.error ? <InlineError error={save.error} /> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? <Spinner /> : null} Сохранить
              </Button>
              <Button type="button" variant="outline" disabled={!saved || run.isPending} onClick={() => run.mutate()}>
                {run.isPending ? <Spinner /> : null} Сделать копию сейчас
              </Button>
            </div>
            {run.error ? <InlineError error={run.error} /> : null}
            {last ? (
              <p role="status" className={`m-0 flex items-start gap-2 ${last.ok ? "text-muted-foreground" : "text-destructive"}`}>
                {last.ok ? (
                  <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-green-600" />
                ) : (
                  <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                )}
                <span>
                  {last.time}: {last.message}
                  {!last.ok && status.last_ok ? ` (последняя удачная — ${status.last_ok.time})` : ""}
                </span>
              </p>
            ) : saved ? (
              <p className="m-0 text-muted-foreground">Копий наружу ещё не было — первая уйдёт в течение часа или по кнопке.</p>
            ) : null}
          </CardContent>
        </Card>
      </form>

      {status.local_last ? (
        <Card role="region" aria-label="Суточная копия на этом Mac" className="max-w-3xl">
          <CardHeader>
            <CardTitle>Суточная копия на этом Mac</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <p role="status" className={`m-0 ${status.local_last.ok ? "text-muted-foreground" : "text-destructive"}`}>
              {status.local_last.time}:{" "}
              {status.local_last.ok
                ? `копия ${status.local_last.file} проверена`
                : `не прошла проверку${status.local_last.error ? `: ${status.local_last.error}` : ""}`}
            </p>
            {!status.local_last.ok && status.local_last_ok ? (
              <p className="m-0 text-muted-foreground">Последняя проверенная — {status.local_last_ok.time}.</p>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <Card role="region" aria-label="Ключ и восстановление" className="max-w-3xl">
        <CardHeader>
          <CardTitle>Ключ и восстановление</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="m-0">
            Ключ шифрования: <code>{status.key_file}</code>. Сохраните его копию отдельно (менеджер паролей, флешка) — без
            него зашифрованную копию не открыть, а в саму копию ключ не попадает.
          </p>
          <p className="m-0">
            Восстановить: <code>{status.restore_hint}</code>
          </p>
        </CardContent>
      </Card>

      <Card role="region" aria-label="Копии на этом Mac" className="max-w-3xl">
        <CardHeader>
          <CardTitle>Копии на этом Mac</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="m-0 text-muted-foreground">
            Папка <code>{status.local_dir}</code>: суточные копии за 7 дней и копии перед обновлениями базы.
          </p>
          {status.local.length ? (
            <ul className="m-0 list-none p-0 text-sm">
              {status.local.map((b) => (
                <li key={b.name} className="flex justify-between gap-4 border-b border-border py-1 last:border-0">
                  <span className="font-mono text-xs">{b.name}</span>
                  <span className="text-muted-foreground">
                    {b.time} · {size(b.size)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-muted-foreground">Копий пока нет.</p>
          )}
        </CardContent>
      </Card>
    </Page>
  );
}

