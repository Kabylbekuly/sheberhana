import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, KeyRoundIcon, TriangleAlertIcon } from "lucide-react";
import type { McpKey, McpKeyCreated, McpLevel, McpMode } from "@sheberhana/shared";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  TextField,
  notifyError,
  notifyOk,
} from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { t } from "@/i18n";
import { ago } from "../../format.ts";
import { createMcpKey, listMcpKeys, qk, revokeMcpKey } from "../../api.ts";

export const LEVEL_LABEL: Record<McpLevel, string> = { read: t("Чтение"), write: t("Запись"), manage: t("Управление") };
export const MODE_LABEL: Record<McpMode, string> = { auto: t("Сам"), ask: t("Спросить владельца") };

const LEVEL_HINT: Record<McpLevel, string> = {
  read: t("только смотреть: проекты, задачи, база знаний"),
  write: t("ещё заводить задачи, заметки и страницы базы знаний"),
  manage: t("ещё планы, исполнители, архив и проекты"),
};

/** Фрагмент конфигурации MCP-клиента (Claude Desktop, Cursor и т. п.) для выданного ключа. */
export function mcpConfig(key: string, origin: string): string {
  return JSON.stringify(
    { mcpServers: { sheberhana: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${key}` } } } },
    null,
    2,
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setDone(true);
        notifyOk(t("Скопировано"));
      },
      () => notifyError(t("Не удалось скопировать — выделите текст и скопируйте вручную")),
    );
  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
      {done ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
      {label}
    </Button>
  );
}

/** Ключ после создания: показывается один раз — с копированием и готовой конфигурацией. */
function CreatedKey({ created, onDone }: { created: McpKeyCreated; onDone: () => void }) {
  const config = mcpConfig(created.key, window.location.origin);
  return (
    <Card data-slot="mcp-key-created" role="region" aria-label={t("Новый ключ")}>
      <CardHeader>
        <CardTitle>{t("Ключ «{name}» создан", { name: created.name })}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p
          role="alert"
          className="m-0 flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-1.5 text-sm text-warning"
        >
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{t("Ключ показывается один раз. Скопируйте его сейчас — потом его не увидеть, только выпустить новый.")}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code data-key className="min-w-0 rounded-md bg-muted px-2 py-1 font-mono text-sm break-all">
            {created.key}
          </code>
          <CopyButton text={created.key} label={t("Скопировать")} />
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">{t("Конфигурация MCP")}</span>
            <CopyButton text={config} label={t("Скопировать конфигурацию")} />
          </div>
          <pre data-config className="m-0 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
            {config}
          </pre>
        </div>
        <Button className="self-start" onClick={onDone}>
          {t("Готово, ключ сохранён")}
        </Button>
      </CardContent>
    </Card>
  );
}

function CreateForm({ onCreated, onCancel }: { onCreated: (k: McpKeyCreated) => void; onCancel: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [level, setLevel] = useState<McpLevel>("read");
  const [mode, setMode] = useState<McpMode>("ask");
  const [empty, setEmpty] = useState(false);
  const create = useMutation({
    mutationFn: () => createMcpKey({ name: name.trim(), level, mode }),
    onSuccess: async (k) => {
      onCreated(k);
      await client.invalidateQueries({ queryKey: qk.mcpKeys() });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() === "") {
      setEmpty(true);
      return;
    }
    setEmpty(false);
    create.mutate();
  };
  const busy = create.isPending;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("Новый ключ")}</CardTitle>
      </CardHeader>
      <CardContent>
        <form aria-label={t("Новый ключ MCP")} noValidate className="flex flex-col gap-3" onSubmit={submit}>
          <TextField
            label={t("Имя")}
            hint={t("Кому выдаёте: «Claude Desktop», «Cursor на ноутбуке»")}
            required
            maxLength={100}
            value={name}
            disabled={busy}
            error={empty ? t("Заполните поле") : undefined}
            onChange={(e) => setName(e.target.value)}
          />
          <SelectField
            label={t("Уровень")}
            hint={LEVEL_HINT[level]}
            value={level}
            disabled={busy}
            options={(["read", "write", "manage"] as const).map((v) => ({ value: v, label: LEVEL_LABEL[v] }))}
            onValueChange={(v) => setLevel(v as McpLevel)}
          />
          <SelectField
            label={t("Режим")}
            hint={
              mode === "ask"
                ? t("действия уровня «Управление» ждут вашего «Разрешить» в «Ждёт меня»")
                : t("все разрешённые уровнем действия выполняются сразу")
            }
            value={mode}
            disabled={busy}
            options={(["ask", "auto"] as const).map((v) => ({ value: v, label: MODE_LABEL[v] }))}
            onValueChange={(v) => setMode(v as McpMode)}
          />
          <InlineError error={create.error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {t("Создать ключ")}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
              {t("Отмена")}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function KeyRow({ k }: { k: McpKey }) {
  const client = useQueryClient();
  const [revoking, setRevoking] = useState(false);
  const revoke = useMutation({
    mutationFn: () => revokeMcpKey(k.id),
    onSuccess: async () => {
      setRevoking(false);
      notifyOk(t("Ключ отозван"), k.name);
      await client.invalidateQueries({ queryKey: qk.mcpKeys() });
    },
  });
  return (
    <li data-key-id={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3">
      <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{k.name}</span>
      <Badge variant={k.level === "manage" ? "default" : "secondary"}>{LEVEL_LABEL[k.level]}</Badge>
      <Badge variant="outline">{MODE_LABEL[k.mode]}</Badge>
      <span className="text-xs whitespace-nowrap text-muted-foreground">
        {k.last_used ? t("последний вызов {when}", { when: ago(k.last_used) }) : t("ещё не вызывался")}
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          revoke.reset();
          setRevoking(true);
        }}
      >
        {t("Отозвать")}
      </Button>
      <ConfirmDialog
        open={revoking}
        title={t("Отозвать ключ?")}
        text={t("Внешний ИИ с ключом «{name}» больше не подключится. Вернуть ключ нельзя — только выпустить новый.", { name: k.name })}
        confirmLabel={t("Отозвать ключ")}
        danger
        busy={revoke.isPending}
        error={revoke.error}
        onClose={() => setRevoking(false)}
        onConfirm={() => revoke.mutate()}
      />
    </li>
  );
}

/** «Внешние ИИ»: личные ключи MCP — список, создание с уровнем и режимом, отзыв. */
export function McpKeysPage() {
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<McpKeyCreated | null>(null);
  const keys = useQuery({ queryKey: qk.mcpKeys(), queryFn: listMcpKeys });

  return (
    <Page
      header={
        <PageHeader
          actions={
            <Button size="sm" disabled={adding || created !== null} onClick={() => setAdding(true)}>
              {t("Создать ключ")}
            </Button>
          }
        />
      }
    >
      <div className="flex max-w-3xl flex-col gap-4">
        <p className="m-0 text-sm text-muted-foreground">
          {t(
            "Ключ даёт внешнему ИИ (Claude Desktop, Cursor и т. п.) доступ к доске через MCP с выбранным уровнем прав. Всё, что он делает, видно во вкладке «Журнал».",
          )}
        </p>
        {created ? <CreatedKey created={created} onDone={() => setCreated(null)} /> : null}
        {adding && !created ? (
          <CreateForm
            onCancel={() => setAdding(false)}
            onCreated={(k) => {
              setAdding(false);
              setCreated(k);
            }}
          />
        ) : null}
        {keys.isError ? (
          <ErrorState error={keys.error} title={t("Не удалось загрузить ключи")} onRetry={() => void keys.refetch()} />
        ) : keys.isPending ? (
          <LoadingState text={t("Загрузка ключей…")} />
        ) : keys.data.length === 0 ? (
          <EmptyState
            className="rounded-md border border-dashed border-border"
            title={t("Ключей пока нет")}
            description={t("Создайте ключ, чтобы подключить внешний ИИ к доске.")}
          />
        ) : (
          <ul aria-label={t("Ключи MCP")} className="m-0 list-none divide-y divide-border rounded-lg border border-border p-0">
            {keys.data.map((k) => (
              <KeyRow key={k.id} k={k} />
            ))}
          </ul>
        )}
      </div>
    </Page>
  );
}
