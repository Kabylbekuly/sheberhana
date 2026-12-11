import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { failRuleOf, type EngineReliability, type ReliabilitySettings } from "@sheberhana/shared";
import { updateReliabilitySettings } from "../../api/engines.ts";
import { qk } from "../../api.ts";
import { t } from "@/i18n";
import { CheckboxField, InlineError, TextField, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

// Правило сбоев (SPR-91-WEB-SHOW_FAIL_RULE): доля сбоев пары за N дней, пометка «отключена правилом», настройки.

/** Ячейка «Сбои за N дн.»: `failures из runs (share%)`; нет `rule` — «—». */
export function FailRuleCell({ item }: { item: EngineReliability }) {
  const r = item.rule;
  if (!r) return <span>—</span>;
  return <span>{t("{failures} из {runs} ({share}%)", { failures: r.failures, runs: r.runs, share: Math.round(r.share * 100) })}</span>;
}

/** Пометки правила в «Состоянии»: «отключена правилом» и «ждёт пробную задачу». */
export function FailRuleBadges({ item }: { item: EngineReliability }) {
  const r = item.rule;
  if (!r?.off) return null;
  return (
    <>
      <Badge variant="destructive">{t("отключена правилом")}</Badge>
      {r.probe_due ? <span className="text-xs text-muted-foreground">{t("ждёт пробную задачу")}</span> : null}
    </>
  );
}

function toInt(s: string): number | null {
  const v = s.trim().replace(",", ".");
  if (v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function FailRuleForm({ settings }: { settings: ReliabilitySettings }) {
  const client = useQueryClient();
  const rule = failRuleOf(settings);
  const [enabled, setEnabled] = useState(rule.enabled);
  const [days, setDays] = useState(String(rule.days));
  const [minRuns, setMinRuns] = useState(String(rule.min_runs));
  const [share, setShare] = useState(String(Math.round(rule.max_failure_share * 1000) / 10));
  const [local, setLocal] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: updateReliabilitySettings,
    onSuccess: (view) => {
      client.setQueryData(qk.reliability(), view);
      notifyOk(t("Правило сохранено"));
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const d = toInt(days);
    const m = toInt(minRuns);
    const s = toInt(share);
    if (d === null || m === null || s === null) {
      setLocal(t("введите числа во все поля"));
      return;
    }
    if (!Number.isInteger(d) || d < 1 || d > 30 || !Number.isInteger(m) || m < 1 || m > 500 || s < 0 || s > 100) {
      setLocal(t("окно — 1–30 дней, минимум запусков — 1–500, порог — 0–100%"));
      return;
    }
    setLocal(null);
    save.mutate({ ...settings, fail_rule: { enabled, days: d, min_runs: m, max_failure_share: s / 100 } });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit}>
      <CheckboxField label={t("Правило включено")} checked={enabled} onCheckedChange={setEnabled} />
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label={t("Окно, дней")} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        <TextField label={t("Минимум запусков")} inputMode="numeric" value={minRuns} onChange={(e) => setMinRuns(e.target.value)} />
        <TextField label={t("Порог доли сбоев, %")} inputMode="decimal" value={share} onChange={(e) => setShare(e.target.value)} />
      </div>
      {local ? <InlineError error={local} /> : null}
      <InlineError error={save.error} title={t("Правило не сохранено")} />
      <div>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Spinner aria-hidden="true" /> : null}
          {t("Сохранить правило")}
        </Button>
      </div>
    </form>
  );
}
