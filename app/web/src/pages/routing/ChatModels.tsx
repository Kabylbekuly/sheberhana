import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Model, RoleModel } from "@sheberhana/shared";
import { plural, t, tNodes } from "@/i18n";
import { listModels, listRoleModels, qk, setRoleModel } from "../../api.ts";
import { Disclosure, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";

interface Option {
  value: string;
  label: string;
}

/** Подпись модели в выборе: `name` (Opus, Sonnet…), без имени — идентификатор. */
function modelLabel(m: Model): string {
  return m.name?.trim() || m.model_id;
}

/**
 * Модель «как у всех»: самая частая среди ролей; при равенстве — та, что встретилась раньше.
 * На сервере такого понятия нет — считается на сайте.
 */
export function commonModel(rows: readonly RoleModel[]): string | undefined {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.model, (counts.get(r.model) ?? 0) + 1);
  let best: string | undefined;
  let max = 0;
  for (const [model, n] of counts) {
    if (n > max) {
      best = model;
      max = n;
    }
  }
  return best;
}

/** Пункты выбора: модели Claude; модель, выпавшая из каталога, — отдельным пунктом, чтобы выбор не соврал. */
function optionsWith(claude: Option[], model: string, name: string): Option[] {
  return claude.some((o) => o.value === model) ? claude : [{ value: model, label: name || model }, ...claude];
}

function RoleRow({
  row,
  claude,
  disabled,
  onPick,
  onReset,
}: {
  row: RoleModel;
  claude: Option[];
  disabled: boolean;
  onPick: (key: string, model: string) => void;
  /** «как у всех» — только у ролей, чья модель отличается от частой. */
  onReset?: () => void;
}) {
  return (
    <li data-role={row.role_key} className="flex items-center justify-between gap-3 border-b px-3 py-2 last:border-b-0">
      <span className="min-w-0 flex-1 text-sm font-medium">{row.title}</span>
      <Select
        size="sm"
        className="min-w-32"
        aria-label={t("Модель для роли {title}", { title: row.title })}
        value={row.model}
        disabled={disabled}
        onValueChange={(v) => onPick(row.role_key, v)}
        options={optionsWith(claude, row.model, row.model_name)}
      />
      {onReset ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={t("Как у всех: {title}", { title: row.title })}
          onClick={onReset}
        >
          {t("как у всех")}
        </Button>
      ) : null}
    </li>
  );
}

function Table({ rows, models }: { rows: RoleModel[]; models: Model[] }) {
  const client = useQueryClient();
  // Одна роль или сразу несколько («Сменить для всех»): по PUT на роль, потом перечитать таблицу.
  const save = useMutation({
    mutationFn: async ({ keys, model }: { keys: string[]; model: string }) => {
      await Promise.all(keys.map((key) => setRoleModel(key, model)));
    },
    onSettled: () => client.invalidateQueries({ queryKey: qk.roleModels() }),
  });

  const claude = models.filter((m) => m.engine === "claude").map((m) => ({ value: m.model_id, label: modelLabel(m) }));
  const common = commonModel(rows);
  if (common === undefined) return <p className="m-0 text-sm text-muted-foreground">{t("Ролей для чатов нет.")}</p>;

  const same = rows.filter((r) => r.model === common);
  const differ = rows.filter((r) => r.model !== common);
  const commonName = claude.find((o) => o.value === common)?.label ?? (same[0]?.model_name || common);
  const busy = save.isPending;
  const pick = (key: string, model: string) => save.mutate({ keys: [key], model });

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <p data-slot="chat-models-summary" className="m-0 text-sm">
          {tNodes("Модель в чате: {model} у {n} {roles}", {
            model: <strong key="model">{commonName}</strong>,
            n: same.length,
            roles: plural(same.length, "роли", "ролей", "ролей"),
          })}
        </p>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span aria-hidden="true">{t("Сменить для всех")}</span>
          <Select
            size="sm"
            className="min-w-32"
            aria-label={t("Сменить для всех")}
            value={common}
            disabled={busy}
            onValueChange={(v) => {
              if (v !== common) save.mutate({ keys: same.map((r) => r.role_key), model: v });
            }}
            options={optionsWith(claude, common, commonName)}
          />
        </div>
      </div>
      {differ.length > 0 ? (
        <ul aria-label={t("Роли с другой моделью")} className="m-0 list-none rounded-lg border p-0">
          {differ.map((r) => (
            <RoleRow key={r.role_key} row={r} claude={claude} disabled={busy} onPick={pick} onReset={() => pick(r.role_key, common)} />
          ))}
        </ul>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">{t("Отличий нет: все роли на одной модели.")}</p>
      )}
      <InlineError error={save.error} />
      <Disclosure title={t("Все роли ({n})", { n: rows.length })} contentClassName="pt-1.5">
        <ul aria-label={t("Все роли")} className="m-0 list-none rounded-lg border p-0">
          {rows.map((r) => (
            <RoleRow key={r.role_key} row={r} claude={claude} disabled={busy} onPick={pick} />
          ))}
        </ul>
      </Disclosure>
    </>
  );
}

/**
 * «Роль → модель в чате» одной строкой: частая модель и число ролей на ней, ниже — только роли с другой
 * моделью; полный список — по раскрытию. Только модели Claude. Ошибки остаются внутри блока.
 */
export function ChatModels() {
  const rows = useQuery({ queryKey: qk.roleModels(), queryFn: listRoleModels });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const failed = rows.error ?? models.error;

  return (
    <section aria-labelledby="chat-models-title" className="flex max-w-3xl flex-col gap-2">
      <h3 id="chat-models-title" className="m-0">
        {t("Роль → модель в чате")}
      </h3>
      <p className="m-0 text-xs text-muted-foreground">
        {t("Модель, на которой роль отвечает в чатах; в чате её можно сменить для одного чата.")}
      </p>
      {failed ? (
        <ErrorState
          error={failed}
          onRetry={() => {
            void rows.refetch();
            void models.refetch();
          }}
        />
      ) : !rows.data || !models.data ? (
        <LoadingState text={t("загрузка моделей ролей…")} />
      ) : (
        <Table rows={rows.data} models={models.data} />
      )}
    </section>
  );
}
