import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RUN_MAX_MIN_MAX, RUN_SILENT_MIN_MAX, type MachineState, type MemoryPressure, type RunLimits as Limits } from "@sheberhana/shared";
import { getRunLimits, updateRunLimits } from "../../api/engines.ts";
import { qk } from "../../api.ts";
import { ErrorState, InlineError, LoadingState, TextField, notifyOk } from "@/components/app";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

// Раздел «Сторож запуска» страницы «Движки»: пределы тишины и всего запуска исполнителя (runner/run-watchdog.ts) и
// состояние машины. Пока машина перегружена, новые исполнители ждут, а запущенным пределы продлеваются (не больше вдвое).

const PRESSURE: Record<MemoryPressure, string> = { normal: "нормальное", warn: "высокое", critical: "критическое" };
const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} ГБ`;
const num = (n: number) => String(Math.round(n * 10) / 10);
const minutes = (n: number) => (n === 0 ? "выключен" : `${n} мин`);

function Fact({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="m-0 font-medium">{value}</dd>
      {hint ? <dd className="m-0 text-xs text-muted-foreground">{hint}</dd> : null}
    </div>
  );
}

function Machine({ m }: { m: MachineState }) {
  return (
    <dl className="m-0 grid gap-3 sm:grid-cols-4">
      <Fact label="Машина сейчас" value={m.overloaded ? "перегружена" : "в норме"} />
      <Fact
        label="Нагрузка за минуту"
        value={num(m.load1)}
        hint={m.load_limit > 0 ? `перегрузка с ${num(m.load_limit)} (ядер: ${m.cores})` : `не учитывается (ядер: ${m.cores})`}
      />
      <Fact label="Давление памяти" value={m.pressure ? PRESSURE[m.pressure] : "система не сообщает"} />
      {m.swap_total_bytes !== undefined && m.swap_used_bytes !== undefined ? (
        <Fact label="Подкачка" value={`${gb(m.swap_used_bytes)} из ${gb(m.swap_total_bytes)}`} hint="для справки: на допуск не влияет" />
      ) : null}
    </dl>
  );
}

/** Целое число минут от 0 до max или текст ошибки. */
function parseMinutes(raw: string, max: number): number | string {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= max ? n : `введите целое число минут от 0 до ${max}`;
}

function LimitsForm({ view }: { view: Limits }) {
  const client = useQueryClient();
  const [silent, setSilent] = useState(String(view.run_silent_min));
  const [max, setMax] = useState(String(view.run_max_min));
  const [errors, setErrors] = useState<{ silent?: string; max?: string }>({});
  const save = useMutation({
    mutationFn: updateRunLimits,
    onSuccess: (next, body) => {
      client.setQueryData(qk.runLimits(), next);
      notifyOk(body.run_silent_min === null ? "Пределы по умолчанию" : "Пределы сохранены");
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const s = parseMinutes(silent, RUN_SILENT_MIN_MAX);
    const m = parseMinutes(max, RUN_MAX_MIN_MAX);
    const next = { ...(typeof s === "string" ? { silent: s } : {}), ...(typeof m === "string" ? { max: m } : {}) };
    setErrors(next);
    if (typeof s === "string" || typeof m === "string") return;
    save.mutate({ run_silent_min: s, run_max_min: m });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <div className="grid max-w-xl gap-3 sm:grid-cols-2">
        <TextField
          label="Предел тишины, мин"
          inputMode="numeric"
          value={silent}
          onChange={(e) => {
            setSilent(e.target.value);
            setErrors((o) => ({ ...o, silent: undefined }));
          }}
          hint={`по умолчанию ${view.default_silent_min}; 0 — выключен`}
          error={errors.silent}
        />
        <TextField
          label="Предел запуска, мин"
          inputMode="numeric"
          value={max}
          onChange={(e) => {
            setMax(e.target.value);
            setErrors((o) => ({ ...o, max: undefined }));
          }}
          hint={`по умолчанию ${view.default_max_min}; 0 — выключен`}
          error={errors.max}
        />
      </div>
      <InlineError error={save.error} title="Пределы не сохранены" />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          Сохранить пределы
        </Button>
        {view.custom_silent || view.custom_max ? (
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() => save.mutate({ run_silent_min: null, run_max_min: null })}
          >
            {`Вернуть по умолчанию (${view.default_silent_min} и ${view.default_max_min} мин)`}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** Раздел «Сторож запуска»: пределы тишины и запуска, перегрузка машины. */
export function RunLimits() {
  const q = useQuery({ queryKey: qk.runLimits(), queryFn: getRunLimits, refetchInterval: 30_000 });
  const v = q.data;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="engines-run-limits">
      <h2 id="engines-run-limits" className="m-0 text-lg font-semibold">
        Сторож запуска
      </h2>
      <p className="m-0 text-muted-foreground">
        Задача встаёт на паузу, если агент молчит дольше предела тишины или запуск идёт дольше предела запуска. Пока машина
        перегружена (давление памяти высокое или нагрузка выше порога), это время не считается: под нагрузкой агент молчит не
        потому, что завис. Продлить предел перегрузка может не больше чем вдвое. Новые исполнители на перегруженной машине не
        запускаются и ждут.
      </p>
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : v ? (
        <>
          {v.machine.overloaded ? (
            <Alert>
              <AlertTitle>Машина перегружена</AlertTitle>
              <AlertDescription>{`${v.machine.overloaded}. Новые исполнители ждут, запущенным пределы продлеваются.`}</AlertDescription>
            </Alert>
          ) : null}
          <Machine m={v.machine} />
          <p className="m-0 text-sm text-muted-foreground">{`Сейчас: тишина — ${minutes(v.run_silent_min)}, запуск — ${minutes(v.run_max_min)}.`}</p>
          <LimitsForm key={`${v.run_silent_min}/${v.run_max_min}/${v.custom_silent}/${v.custom_max}`} view={v} />
        </>
      ) : null}
    </section>
  );
}
