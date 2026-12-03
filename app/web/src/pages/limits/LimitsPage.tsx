import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_ENGINE_LIMIT, QUOTA_ENGINES } from "@sheberhana/shared";
import type { EngineLimit, EngineLimits, EngineQuota, QuotaPeriod } from "@sheberhana/shared";
import { getLimits, getQuota, qk, updateLimits } from "../../api.ts";
import {
  ErrorState,
  InlineError,
  LoadingState,
  Page,
  PageHeader,
  SelectField,
  SwitchField,
  TextField,
  notifyOk,
} from "@/components/app";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { money, tokens } from "../../format.ts";

const WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];

interface Draft {
  enabled: boolean;
  hours: string;
  winTokens: string;
  winUsd: string;
  weekTokens: string;
  weekUsd: string;
  weekday: string;
  time: string;
}

type Errors = Partial<Record<"hours" | "winTokens" | "winUsd" | "weekTokens" | "weekUsd" | "time", string>>;

const text = (n: number | null) => (n === null ? "" : String(n));

function toDraft(limit: EngineLimit | undefined): Draft {
  const l = limit ?? DEFAULT_ENGINE_LIMIT;
  return {
    enabled: limit !== undefined,
    hours: String(l.window_hours),
    winTokens: text(l.window_tokens),
    winUsd: text(l.window_usd),
    weekTokens: text(l.week_tokens),
    weekUsd: text(l.week_usd),
    weekday: String(l.week_start.weekday),
    time: l.week_start.time,
  };
}

function parseTokens(s: string): number | null | undefined {
  const t = s.trim();
  if (t === "") return null;
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseUsd(s: string): number | null | undefined {
  const t = s.trim().replace(",", ".");
  if (t === "") return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Проверить черновик; на успехе — лимит движка. */
function validate(d: Draft): { limit?: EngineLimit; errors: Errors } {
  const errors: Errors = {};
  const hoursText = d.hours.trim();
  const hours = Number(hoursText);
  if (!/^\d+$/.test(hoursText) || hours < 1 || hours > 168) errors.hours = "Целое число от 1 до 168";
  const winTokens = parseTokens(d.winTokens);
  if (winTokens === undefined) errors.winTokens = "Целое число больше 0 или пусто";
  const weekTokens = parseTokens(d.weekTokens);
  if (weekTokens === undefined) errors.weekTokens = "Целое число больше 0 или пусто";
  const winUsd = parseUsd(d.winUsd);
  if (winUsd === undefined) errors.winUsd = "Число больше 0 или пусто";
  const weekUsd = parseUsd(d.weekUsd);
  if (weekUsd === undefined) errors.weekUsd = "Число больше 0 или пусто";
  const time = d.time.trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) errors.time = "Время в виде ЧЧ:ММ";
  if (Object.keys(errors).length > 0) return { errors };
  return {
    errors,
    limit: {
      window_hours: hours,
      window_tokens: winTokens ?? null,
      window_usd: winUsd ?? null,
      week_tokens: weekTokens ?? null,
      week_usd: weekUsd ?? null,
      week_start: { weekday: Number(d.weekday), time },
    },
  };
}

function periodLine(label: string, p: QuotaPeriod): string | null {
  const parts: string[] = [];
  if (p.limit_tokens !== null) parts.push(`${tokens(p.spent_tokens)} из ${tokens(p.limit_tokens)}`);
  if (p.limit_usd !== null) parts.push(`${money(p.spent_usd)} из ${money(p.limit_usd)}`);
  if (parts.length === 0) return null;
  const reset = p.resets_at ? `, сброс в ${p.resets_at.slice(11, 16)}` : "";
  return `${label}: потрачено ${parts.join(" и ")}${reset}`;
}

function QuotaLines({ q }: { q: EngineQuota }) {
  const lines = [periodLine("окно", q.window), periodLine("неделя", q.week)].filter((l): l is string => l !== null);
  if (lines.length === 0) return null;
  return (
    <ul aria-label={`Запас: ${q.engine}`} className="m-0 flex list-none flex-col gap-0.5 p-0 text-muted-foreground">
      {lines.map((l) => (
        <li key={l}>{l}</li>
      ))}
    </ul>
  );
}

function EngineCard({
  engine,
  draft,
  errors,
  disabled,
  onChange,
}: {
  engine: string;
  draft: Draft;
  errors: Errors;
  disabled: boolean;
  onChange: (patch: Partial<Draft>) => void;
}) {
  const off = disabled || !draft.enabled;
  return (
    <Card role="region" aria-label={engine} className="max-w-3xl">
      <CardHeader>
        <CardTitle className="capitalize">{engine}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <SwitchField
          label={`Учитывать лимиты ${engine}`}
          checked={draft.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => onChange({ enabled })}
        />
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-[repeat(4,160px)]" data-testid="limit-fields">
          <TextField
            label="Окно, часов"
            inputMode="numeric"
            hint={`по умолчанию ${DEFAULT_ENGINE_LIMIT.window_hours}`}
            value={draft.hours}
            error={errors.hours}
            disabled={off}
            onChange={(e) => onChange({ hours: e.target.value })}
          />
          <TextField
            label="На окно: токенов"
            inputMode="numeric"
            value={draft.winTokens}
            error={errors.winTokens}
            disabled={off}
            onChange={(e) => onChange({ winTokens: e.target.value })}
          />
          <TextField
            label="На окно: $"
            inputMode="decimal"
            value={draft.winUsd}
            error={errors.winUsd}
            disabled={off}
            onChange={(e) => onChange({ winUsd: e.target.value })}
          />
          {/* окно — первая строка, неделя — вторая */}
          <div className="hidden sm:block" />
          <TextField
            label="На неделю: токенов"
            inputMode="numeric"
            value={draft.weekTokens}
            error={errors.weekTokens}
            disabled={off}
            onChange={(e) => onChange({ weekTokens: e.target.value })}
          />
          <TextField
            label="На неделю: $"
            inputMode="decimal"
            value={draft.weekUsd}
            error={errors.weekUsd}
            disabled={off}
            onChange={(e) => onChange({ weekUsd: e.target.value })}
          />
          <SelectField
            label="Неделя начинается: день"
            value={draft.weekday}
            hint={`по умолчанию ${WEEKDAYS[DEFAULT_ENGINE_LIMIT.week_start.weekday - 1]}`}
            disabled={off}
            options={WEEKDAYS.map((label, i) => ({ value: String(i + 1), label }))}
            onChange={(e) => onChange({ weekday: e.target.value })}
          />
          <TextField
            label="Неделя начинается: время"
            placeholder="ЧЧ:ММ"
            hint={`по умолчанию ${DEFAULT_ENGINE_LIMIT.week_start.time}`}
            value={draft.time}
            error={errors.time}
            disabled={off}
            onChange={(e) => onChange({ time: e.target.value })}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function Form({ initial, quota }: { initial: EngineLimits; quota: EngineQuota[] | undefined }) {
  const client = useQueryClient();
  const names: string[] = [
    ...QUOTA_ENGINES,
    ...Object.keys(initial.engines).filter((n) => !(QUOTA_ENGINES as readonly string[]).includes(n)),
  ];
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(names.map((n) => [n, toDraft(initial.engines[n])])),
  );
  const [errors, setErrors] = useState<Record<string, Errors>>({});

  const save = useMutation({
    mutationFn: updateLimits,
    onSuccess: async (saved) => {
      client.setQueryData(qk.limits(), saved);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.limits() }),
        client.invalidateQueries({ queryKey: qk.quota() }),
      ]);
      notifyOk("Сохранено");
    },
  });

  function change(name: string, patch: Partial<Draft>) {
    setDrafts((prev) => {
      const cur = prev[name]!;
      let next = { ...cur, ...patch };
      // Включение движка без записи подставляет значения по умолчанию.
      if (patch.enabled === true && !cur.enabled && initial.engines[name] === undefined) {
        next = { ...toDraft(undefined), enabled: true };
      }
      return { ...prev, [name]: next };
    });
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const body: EngineLimits = { engines: {} };
    const allErrors: Record<string, Errors> = {};
    for (const name of names) {
      const d = drafts[name]!;
      if (!d.enabled) continue;
      const r = validate(d);
      if (r.limit) body.engines[name] = r.limit;
      else allErrors[name] = r.errors;
    }
    setErrors(allErrors);
    if (Object.keys(allErrors).length > 0) return;
    save.mutate(body);
  }

  const shown = names
    .filter((n) => drafts[n]!.enabled)
    .map((n) => quota?.find((q) => q.engine === n))
    .filter((q): q is EngineQuota => q !== undefined);

  return (
    <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
      {names.map((name) => (
        <EngineCard
          key={name}
          engine={name}
          draft={drafts[name]!}
          errors={errors[name] ?? {}}
          disabled={save.isPending}
          onChange={(patch) => change(name, patch)}
        />
      ))}
      <InlineError error={save.error} />
      <div>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          Сохранить
        </Button>
      </div>
      {shown.length > 0 ? (
        <section aria-label="Текущий запас" className="flex flex-col gap-2">
          {shown.map((q) => (
            <div key={q.engine}>
              <strong>{q.engine}</strong>
              <QuotaLines q={q} />
            </div>
          ))}
        </section>
      ) : null}
    </form>
  );
}

export function LimitsPage() {
  const limits = useQuery({ queryKey: qk.limits(), queryFn: getLimits });
  const quota = useQuery({ queryKey: qk.quota(), queryFn: getQuota });

  return (
    <Page header={<PageHeader />}>
      <div className="flex max-w-3xl flex-col gap-1 text-muted-foreground">
        <p className="m-0">
          Приложение считает расход по своим запускам; CLI свой остаток не сообщает. Пустое поле — лимит не задан.
        </p>
        <p className="m-0">
          Токены считаются как на странице «Расход»: вход + выход + кэш (чтение и запись). Доллары — расчётная цена.
        </p>
      </div>
      {limits.error ? (
        <ErrorState error={limits.error} onRetry={() => void limits.refetch()} />
      ) : !limits.data ? (
        <LoadingState />
      ) : (
        <Form initial={limits.data} quota={quota.data?.engines} />
      )}
    </Page>
  );
}
