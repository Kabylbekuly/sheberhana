import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FAILURE_KINDS, failRuleOf, reliabilityKey, type EngineReliability, type FailureKind, type ReliabilityOverride, type ReliabilitySettings } from "@sheberhana/shared";
import { FailRuleBadges, FailRuleCell, FailRuleForm } from "./FailRule.tsx";
import { getEngineReliability, updateReliabilitySettings, type EngineReliabilityView } from "../../api/engines.ts";
import { qk } from "../../api.ts";
import { t } from "@/i18n";
import { EmptyState, ErrorState, InlineError, LoadingState, TextField, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

// Раздел «Надёжность» страницы «Движки» (SPR-52-WEB-ENGINE_RELIABILITY): сбои по видам, серия без сбоев,
// пометка «ненадёжный» по паре движок+модель, ручные пометки и порог.

const FAILURE_KIND_TEXT: Record<FailureKind, string> = {
  start: "не запустился",
  quit: "вышел, не закрыв",
  stuck: "зациклился",
  max_turns: "потолок ходов",
  network: "сеть",
};

const percent = (share: number) => `${Math.round(share * 100)}%`;

/** Пометка владельца для пары; `Object.hasOwn` — ключи из данных не должны совпасть с прототипом. */
function overrideOf(settings: ReliabilitySettings, key: string): ReliabilityOverride | undefined {
  return Object.hasOwn(settings.overrides, key) ? settings.overrides[key] : undefined;
}

/** Новые настройки с изменённой пометкой пары; `null` — снять пометку, решает сервис. */
function withOverride(settings: ReliabilitySettings, key: string, value: ReliabilityOverride | null): ReliabilitySettings {
  const overrides: Record<string, ReliabilityOverride> = {};
  for (const [k, v] of Object.entries(settings.overrides)) if (k !== key) overrides[k] = v;
  if (value) overrides[key] = value;
  return { ...settings, overrides };
}

function StateBadge({ item }: { item: EngineReliability }) {
  const manual = item.source === "override";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {item.unreliable ? (
        <Badge variant="destructive">{t("ненадёжный")}</Badge>
      ) : item.source === "too_few" ? (
        <Badge variant="outline">{t("мало данных")}</Badge>
      ) : (
        <Badge className="bg-success text-success-foreground">{t("надёжный")}</Badge>
      )}
      {manual ? <span className="text-xs text-muted-foreground">{t("вручную")}</span> : null}
      <FailRuleBadges item={item} />
    </div>
  );
}

function Kinds({ item }: { item: EngineReliability }) {
  const parts = FAILURE_KINDS.flatMap((k) => {
    const n = Object.hasOwn(item.kinds, k) ? (item.kinds[k] ?? 0) : 0;
    return n > 0 ? [`${t(FAILURE_KIND_TEXT[k])} ${n}`] : [];
  });
  return (
    <div className="flex flex-col gap-1">
      <span>{parts.length ? parts.join(" · ") : "—"}</span>
      {item.last_failure ? (
        <span className="break-words text-xs text-muted-foreground" title={item.last_failure.text}>
          {t("последний: {time}", { time: `${item.last_failure.time}${item.last_failure.task_id ? ` · ${item.last_failure.task_id}` : ""}` })}
        </span>
      ) : null}
    </div>
  );
}

function RowActions({
  item,
  settings,
  busy,
  onSave,
}: {
  item: EngineReliability;
  settings: ReliabilitySettings;
  busy: boolean;
  onSave: (s: ReliabilitySettings) => void;
}) {
  const key = reliabilityKey(item.engine, item.model);
  const current = overrideOf(settings, key);
  const set = (v: ReliabilityOverride | null) => onSave(withOverride(settings, key, v));
  const name = `${item.engine}${item.model ? ` / ${item.model}` : ""}`;
  return (
    <div className="flex flex-wrap gap-2">
      {current !== "unreliable" ? (
        <Button variant="outline" size="sm" disabled={busy} aria-label={t("Пометить ненадёжным: {name}", { name })} onClick={() => set("unreliable")}>
          {t("Пометить ненадёжным")}
        </Button>
      ) : null}
      {item.unreliable ? (
        <Button variant="outline" size="sm" disabled={busy} aria-label={t("Снять пометку: {name}", { name })} onClick={() => set("reliable")}>
          {t("Снять пометку")}
        </Button>
      ) : null}
      {current ? (
        <Button variant="ghost" size="sm" disabled={busy} aria-label={t("Как считает сервис: {name}", { name })} onClick={() => set(null)}>
          {t("Как считает сервис")}
        </Button>
      ) : null}
    </div>
  );
}

function ThresholdForm({ settings }: { settings: ReliabilitySettings }) {
  const client = useQueryClient();
  const [win, setWin] = useState(String(settings.window));
  const [minRuns, setMinRuns] = useState(String(settings.min_runs));
  const [share, setShare] = useState(String(Math.round(settings.max_failure_share * 1000) / 10));
  const [local, setLocal] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: updateReliabilitySettings,
    onSuccess: (view) => {
      client.setQueryData(qk.reliability(), view);
      notifyOk(t("Порог сохранён"));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const w = Number(win);
    const m = Number(minRuns);
    const s = Number(share.replace(",", "."));
    if (![w, m, s].every((n) => Number.isFinite(n)) || win.trim() === "" || minRuns.trim() === "" || share.trim() === "") {
      setLocal(t("введите числа во все поля"));
      return;
    }
    setLocal(null);
    save.mutate({ ...settings, window: w, min_runs: m, max_failure_share: s / 100 });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit}>
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label={t("Окно, запусков")} inputMode="numeric" value={win} onChange={(e) => setWin(e.target.value)} />
        <TextField label={t("Минимум запусков")} inputMode="numeric" value={minRuns} onChange={(e) => setMinRuns(e.target.value)} />
        <TextField label={t("Доля сбоев, %")} inputMode="decimal" value={share} onChange={(e) => setShare(e.target.value)} />
      </div>
      {local ? <InlineError error={local} /> : null}
      <InlineError error={save.error} title={t("Порог не сохранён")} />
      <div>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить порог")}
        </Button>
      </div>
    </form>
  );
}

function ReliabilityTable({ view }: { view: EngineReliabilityView }) {
  const client = useQueryClient();
  const mark = useMutation({
    mutationFn: updateReliabilitySettings,
    onSuccess: (next) => client.setQueryData(qk.reliability(), next),
    onError: (e) => notifyError(e, t("Пометка не сохранена")),
  });
  if (view.items.length === 0) return <EmptyState title={t("запусков исполнителей ещё не было")} />;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t("Движок")}</TableHead>
          <TableHead>{t("Модель")}</TableHead>
          <TableHead>{t("Запусков")}</TableHead>
          <TableHead>{t("Сбоев (доля)")}</TableHead>
          <TableHead>{t("Сбои за {days} дн.", { days: failRuleOf(view.settings).days })}</TableHead>
          <TableHead>{t("Виды")}</TableHead>
          <TableHead>{t("Серия без сбоев")}</TableHead>
          <TableHead>{t("Состояние")}</TableHead>
          <TableHead>{t("Действия")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {view.items.map((item) => (
          <TableRow key={reliabilityKey(item.engine, item.model)}>
            <TableCell className="align-top font-mono font-medium">{item.engine}</TableCell>
            <TableCell className="align-top font-mono text-xs">
              {item.model || <span className="font-sans text-muted-foreground">{t("движок целиком")}</span>}
            </TableCell>
            <TableCell className="align-top">{item.runs}</TableCell>
            <TableCell className="align-top">{`${item.failures} (${percent(item.share)})`}</TableCell>
            <TableCell className="align-top">
              <FailRuleCell item={item} />
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <Kinds item={item} />
            </TableCell>
            <TableCell className="align-top">{item.streak}</TableCell>
            <TableCell className="align-top">
              <StateBadge item={item} />
            </TableCell>
            <TableCell className="align-top">
              <RowActions item={item} settings={view.settings} busy={mark.isPending} onSave={(s) => mark.mutate(s)} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Раздел «Надёжность»: таблица пар движок+модель и порог «ненадёжный». */
export function Reliability() {
  const q = useQuery({ queryKey: qk.reliability(), queryFn: getEngineReliability });
  const s = q.data?.settings;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="engines-reliability">
      <h2 id="engines-reliability" className="m-0 text-lg font-semibold">
        {t("Надёжность")}
      </h2>
      <p className="m-0 text-muted-foreground">
        {t(
          "Сбои исполнителей по паре движок+модель за последние запуски. «Ненадёжный» не берёт сложные задачи и уступает место следующему звену запасной цепочки.",
        )}
      </p>
      <p className="m-0 text-muted-foreground">
        {t(
          "Пара с долей сбоев выше порога правила не получает задачи кода и планы; раз в сутки ей даётся одна лёгкая пробная задача. Лимит, вход и перегрузка машины сбоями не считаются.",
        )}
      </p>
      {q.isPending ? (
        <LoadingState />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <>
          <ReliabilityTable view={q.data} />
          <h3 className="m-0 text-base font-semibold">{t("Порог «ненадёжный»")}</h3>
          <ThresholdForm key={s ? `${s.window}/${s.min_runs}/${s.max_failure_share}` : ""} settings={q.data.settings} />
          <h3 className="m-0 text-base font-semibold">{t("Правило сбоев")}</h3>
          <FailRuleForm key={JSON.stringify(failRuleOf(q.data.settings))} settings={q.data.settings} />
        </>
      )}
    </section>
  );
}
