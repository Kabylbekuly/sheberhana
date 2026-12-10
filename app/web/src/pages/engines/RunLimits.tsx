import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RUN_MAX_MIN_MAX, RUN_SILENT_MIN_MAX, type MachineState, type MemoryPressure, type RunLimits as Limits } from "@sheberhana/shared";
import { getRunLimits, updateRunLimits } from "../../api/engines.ts";
import { qk } from "../../api.ts";
import { t } from "@/i18n";
import { ErrorState, InlineError, LoadingState, TextField, notifyOk } from "@/components/app";
import { MachineMemory } from "@/components/app/ProcessMemory.tsx";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

// Раздел «Сторож запуска» страницы «Движки»: пределы тишины и всего запуска исполнителя (runner/run-watchdog.ts) и
// состояние машины. Пока машина перегружена, новые исполнители ждут, а запущенным пределы продлеваются (не больше вдвое).

const PRESSURE: Record<MemoryPressure, string> = { normal: "нормальное", warn: "высокое", critical: "критическое" };
const gb = (bytes: number) => t("{n} ГБ", { n: (bytes / 2 ** 30).toFixed(1) });
const num = (n: number) => String(Math.round(n * 10) / 10);
const minutes = (n: number) => (n === 0 ? t("выключен") : t("{n} мин", { n }));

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
      <Fact label={t("Машина сейчас")} value={m.overloaded ? t("перегружена") : t("в норме")} />
      <Fact
        label={t("Нагрузка за минуту")}
        value={num(m.load1)}
        hint={
          m.load_limit > 0
            ? t("перегрузка с {limit} (ядер: {cores})", { limit: num(m.load_limit), cores: m.cores })
            : t("не учитывается (ядер: {cores})", { cores: m.cores })
        }
      />
      <Fact label={t("Давление памяти")} value={m.pressure && Object.hasOwn(PRESSURE, m.pressure) ? t(PRESSURE[m.pressure]) : t("система не сообщает")} />
      {m.swap_total_bytes !== undefined && m.swap_used_bytes !== undefined ? (
        <Fact
          label={t("Подкачка")}
          value={t("{used} из {total}", { used: gb(m.swap_used_bytes), total: gb(m.swap_total_bytes) })}
          hint={t("для справки: на допуск не влияет")}
        />
      ) : null}
    </dl>
  );
}

/** Целое число минут от 0 до max или текст ошибки. */
function parseMinutes(raw: string, max: number): number | string {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= max ? n : t("введите целое число минут от 0 до {max}", { max });
}

function LimitsForm({ view }: { view: Limits }) {
  const client = useQueryClient();
  const [silent, setSilent] = useState(String(view.run_silent_min));
  const [max, setMax] = useState(String(view.run_max_min));
  // ожидание ответа живой сессией (окно «Терминал»); старый сервис поля не присылает — поля нет
  const hasWait = view.live_wait_min !== undefined;
  const [wait, setWait] = useState(String(view.live_wait_min ?? ""));
  const [errors, setErrors] = useState<{ silent?: string; max?: string; wait?: string }>({});
  const save = useMutation({
    mutationFn: updateRunLimits,
    onSuccess: (next, body) => {
      client.setQueryData(qk.runLimits(), next);
      notifyOk(body.run_silent_min === null ? t("Пределы по умолчанию") : t("Пределы сохранены"));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const s = parseMinutes(silent, RUN_SILENT_MIN_MAX);
    const m = parseMinutes(max, RUN_MAX_MIN_MAX);
    const w = hasWait ? parseMinutes(wait, RUN_MAX_MIN_MAX) : 0;
    const next = {
      ...(typeof s === "string" ? { silent: s } : {}),
      ...(typeof m === "string" ? { max: m } : {}),
      ...(typeof w === "string" ? { wait: w } : {}),
    };
    setErrors(next);
    if (typeof s === "string" || typeof m === "string" || typeof w === "string") return;
    save.mutate({ run_silent_min: s, run_max_min: m, ...(hasWait ? { live_wait_min: w } : {}) });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <div className="grid max-w-xl gap-3 sm:grid-cols-2">
        <TextField
          label={t("Предел тишины, мин")}
          inputMode="numeric"
          value={silent}
          onChange={(e) => {
            setSilent(e.target.value);
            setErrors((o) => ({ ...o, silent: undefined }));
          }}
          hint={t("по умолчанию {n}; 0 — выключен", { n: view.default_silent_min })}
          error={errors.silent}
        />
        <TextField
          label={t("Предел запуска, мин")}
          inputMode="numeric"
          value={max}
          onChange={(e) => {
            setMax(e.target.value);
            setErrors((o) => ({ ...o, max: undefined }));
          }}
          hint={t("по умолчанию {n}; 0 — выключен", { n: view.default_max_min })}
          error={errors.max}
        />
        {hasWait ? (
          <TextField
            label={t("Ожидание ответа, мин")}
            inputMode="numeric"
            value={wait}
            onChange={(e) => {
              setWait(e.target.value);
              setErrors((o) => ({ ...o, wait: undefined }));
            }}
            hint={t("Сколько живая сессия агента ждёт вашего ответа на вопрос, прежде чем задача встанет на паузу; 0 — не ждать.")}
            error={errors.wait}
          />
        ) : null}
      </div>
      <InlineError error={save.error} title={t("Пределы не сохранены")} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить пределы")}
        </Button>
        {view.custom_silent || view.custom_max || view.custom_live_wait ? (
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() => save.mutate({ run_silent_min: null, run_max_min: null, ...(hasWait ? { live_wait_min: null } : {}) })}
          >
            {t("Вернуть по умолчанию ({a} и {b} мин)", { a: view.default_silent_min, b: view.default_max_min })}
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
        {t("Сторож запуска")}
      </h2>
      <p className="m-0 text-muted-foreground">
        {t(
          "Задача встаёт на паузу, если агент молчит дольше предела тишины или запуск идёт дольше предела запуска. Пока машина перегружена (давление памяти высокое или нагрузка выше порога), это время не считается: под нагрузкой агент молчит не потому, что завис. Продлить предел перегрузка может не больше чем вдвое. Новые исполнители на перегруженной машине не запускаются и ждут.",
        )}
      </p>
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : v ? (
        <>
          {v.machine.overloaded ? (
            <Alert>
              <AlertTitle>{t("Машина перегружена")}</AlertTitle>
              <AlertDescription>
                {t("{reason}. Новые исполнители ждут, запущенным пределы продлеваются.", { reason: v.machine.overloaded })}
              </AlertDescription>
            </Alert>
          ) : null}
          <Machine m={v.machine} />
          <MachineMemory />
          <p className="m-0 text-sm text-muted-foreground">{t("Сейчас: тишина — {silent}, запуск — {max}.", { silent: minutes(v.run_silent_min), max: minutes(v.run_max_min) })}</p>
          <LimitsForm key={`${v.run_silent_min}/${v.run_max_min}/${v.custom_silent}/${v.custom_max}`} view={v} />
        </>
      ) : null}
    </section>
  );
}
