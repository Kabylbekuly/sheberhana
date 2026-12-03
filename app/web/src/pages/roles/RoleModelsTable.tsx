import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Model, RoleModel } from "@sheberhana/shared";
import { listModels, listRoleModels, qk, setRoleModel } from "../../api.ts";
import { ErrorState, InlineError, LoadingState } from "@/components/app";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

/** Подпись модели в выборе: `name` (Opus, Sonnet…), без имени — идентификатор. */
function modelLabel(m: Model): string {
  return m.name?.trim() || m.model_id;
}

function Row({
  row,
  claude,
  pending,
  onPick,
}: {
  row: RoleModel;
  claude: Model[];
  pending: boolean;
  onPick: (key: string, model: string) => void;
}) {
  // Текущая модель могла выпасть из каталога — показываем её, чтобы выбор не соврал.
  const known = claude.some((m) => m.model_id === row.model);
  return (
    <li className="flex items-center justify-between gap-3 border-b px-3 py-2 last:border-b-0">
      <span className="min-w-0 flex-1 text-sm font-medium">{row.title}</span>
      <NativeSelect
        size="sm"
        aria-label={`Модель для роли ${row.title}`}
        value={row.model}
        disabled={pending}
        onChange={(e) => onPick(row.role_key, e.target.value)}
      >
        {known ? null : <NativeSelectOption value={row.model}>{row.model_name}</NativeSelectOption>}
        {claude.map((m) => (
          <NativeSelectOption key={m.id} value={m.model_id}>
            {modelLabel(m)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </li>
  );
}

/** Таблица «Роль → модель в чате»: только модели Claude. Ошибки остаются внутри блока. */
export function RoleModelsTable() {
  const client = useQueryClient();
  const rows = useQuery({ queryKey: qk.roleModels(), queryFn: listRoleModels });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const save = useMutation({
    mutationFn: ({ key, model }: { key: string; model: string }) => setRoleModel(key, model),
    onSettled: () => client.invalidateQueries({ queryKey: qk.roleModels() }),
  });

  const claude = (models.data ?? []).filter((m) => m.engine === "claude");
  const pick = (key: string, model: string) => save.mutate({ key, model });

  return (
    <section aria-labelledby="role-models-title" className="flex flex-col gap-1.5">
      <h3 id="role-models-title" className="m-0 text-sm font-semibold">
        Роль → модель в чате
      </h3>
      <p className="m-0 text-xs text-muted-foreground">
        Модель, на которой роль отвечает в чатах; в чате её можно сменить для одного чата.
      </p>
      {rows.isPending ? (
        <LoadingState />
      ) : rows.isError ? (
        <ErrorState error={rows.error} onRetry={() => void rows.refetch()} />
      ) : rows.data.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">Ролей для чатов нет.</p>
      ) : (
        <ul className="m-0 list-none rounded-lg border p-0">
          {rows.data.map((r) => (
            <Row
              key={r.role_key}
              row={r}
              claude={claude}
              pending={save.isPending && save.variables?.key === r.role_key}
              onPick={pick}
            />
          ))}
        </ul>
      )}
      <InlineError error={save.error} />
    </section>
  );
}
