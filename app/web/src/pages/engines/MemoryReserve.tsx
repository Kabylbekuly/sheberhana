import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MIN_FREE_MB_MAX, MIN_FREE_MB_MIN, SMALL_MACHINE_GB, type MemorySettings } from "@sheberhana/shared";
import { getMemorySettings, updateMemorySettings } from "../../api/engines.ts";
import { qk } from "../../api.ts";
import { t } from "@/i18n";
import { ErrorState, InlineError, LoadingState, TextField, notifyOk } from "@/components/app";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

// Раздел «Память машины» страницы «Движки»: сколько памяти на машине, запас для допуска исполнителя
// (runner/capacity.ts) и его настройка. Сюда ведёт отказ «ждёт памяти» («Настройки → Движки → Память машины»).

const gb = (mb: number) => t("{n} ГБ", { n: (mb / 1024).toFixed(1) });
const gbOfBytes = (bytes: number) => gb(bytes / 2 ** 20);
const totalGb = (bytes: number) => Math.round(bytes / 2 ** 30);
const range = () => t("от {from} до {to} ГБ", { from: MIN_FREE_MB_MIN / 1024, to: MIN_FREE_MB_MAX / 1024 });

function Fact({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="m-0 font-medium">{value}</dd>
      {hint ? <dd className="m-0 text-xs text-muted-foreground">{hint}</dd> : null}
    </div>
  );
}

function Facts({ view }: { view: MemorySettings }) {
  const freeMb = view.available_bytes / 2 ** 20;
  const needMb = view.min_free_mb + view.agent_mb;
  const short = needMb - freeMb;
  return (
    <dl className="m-0 grid gap-3 sm:grid-cols-4">
      <Fact label={t("Память машины")} value={t("{n} ГБ", { n: totalGb(view.total_bytes) })} />
      <Fact label={t("Свободно сейчас")} value={gbOfBytes(view.available_bytes)} />
      <Fact
        label={t("Запас")}
        value={gb(view.min_free_mb)}
        hint={view.custom ? t("свой; по умолчанию {gb}", { gb: gb(view.auto_min_free_mb) }) : t("по умолчанию для этой машины")}
      />
      <Fact
        label={t("Нужно для исполнителя")}
        value={gb(needMb)}
        hint={short > 0 ? t("сейчас не хватает {gb}", { gb: gb(short) }) : t("сейчас хватает")}
      />
    </dl>
  );
}

function ReserveForm({ view }: { view: MemorySettings }) {
  const client = useQueryClient();
  const [value, setValue] = useState(String(view.min_free_mb / 1024));
  const [local, setLocal] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: updateMemorySettings,
    onSuccess: (next, body) => {
      client.setQueryData(qk.memory(), next);
      notifyOk(body.min_free_mb === null ? t("Запас по умолчанию") : t("Запас сохранён"));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const n = Number(value.replace(",", "."));
    const mb = Math.round(n * 1024);
    if (value.trim() === "" || !Number.isFinite(n) || mb < MIN_FREE_MB_MIN || mb > MIN_FREE_MB_MAX) {
      setLocal(t("введите число {range}", { range: range() }));
      return;
    }
    setLocal(null);
    save.mutate({ min_free_mb: mb });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit}>
      <div className="max-w-xs">
        <TextField label={t("Запас, ГБ")} inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} />
      </div>
      {local ? <InlineError error={local} /> : null}
      <InlineError error={save.error} title={t("Запас не сохранён")} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить запас")}
        </Button>
        {view.custom ? (
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => save.mutate({ min_free_mb: null })}>
            {t("Вернуть по умолчанию ({gb})", { gb: gb(view.auto_min_free_mb) })}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** Раздел «Память машины»: память, запас для допуска исполнителя и его настройка. */
export function MemoryReserve() {
  const q = useQuery({ queryKey: qk.memory(), queryFn: getMemorySettings });
  const v = q.data;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="engines-memory">
      <h2 id="engines-memory" className="m-0 text-lg font-semibold">
        {t("Память машины")}
      </h2>
      <p className="m-0 text-muted-foreground">
        {t(
          "Исполнитель запускается, только если свободной памяти не меньше запаса плюс около 0,5 ГБ на каждого агента. По умолчанию запас — восьмая часть памяти машины, от 1 до 4 ГБ. Меньший запас пускает исполнителей при меньшей свободной памяти, но машина чаще уходит в подкачку и тормозит.",
        )}
      </p>
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : v ? (
        <>
          {totalGb(v.total_bytes) <= SMALL_MACHINE_GB ? (
            <Alert>
              <AlertTitle>{t("На машине всего {n} ГБ памяти", { n: totalGb(v.total_bytes) })}</AlertTitle>
              <AlertDescription>
                {t(
                  "Если исполнители ждут памяти, закройте лишние программы или уменьшите запас ниже. Одновременно лучше держать одного-двух исполнителей.",
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          <Facts view={v} />
          <ReserveForm key={`${v.min_free_mb}/${v.custom}`} view={v} />
        </>
      ) : null}
    </section>
  );
}
