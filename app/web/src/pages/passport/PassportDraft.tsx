import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PassportFieldSchema } from "@sheberhana/shared";
import type { Passport, PassportDraft as Draft, PassportField } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InlineError } from "@/components/app";
import { t } from "@/i18n";
import { acceptPassportDraft, qk, rejectPassportDraft } from "../../api.ts";
import { FIELD_LABEL } from "./text.ts";

const show = (v: string | string[]): string => (Array.isArray(v) ? v.join(", ") : v);

/** Поля, которые черновик предлагает (по порядку паспорта). */
export function draftFields(d: Draft): PassportField[] {
  return PassportFieldSchema.options.filter((f) => d[f] !== undefined);
}

/** Сравнение «сейчас / предлагается / почему» по каждому полю черновика, галочки, применить или отклонить. */
export function PassportDraftCompare({ pid, passport, draft }: { pid: number; passport: Passport; draft: Draft }) {
  const client = useQueryClient();
  const fields = draftFields(draft);
  const [picked, setPicked] = useState<Set<PassportField>>(() => new Set(fields));
  const done = () => client.removeQueries({ queryKey: qk.passportDraft(pid) });

  const accept = useMutation({
    mutationFn: () => acceptPassportDraft(pid, fields.filter((f) => picked.has(f))),
    onSuccess: async (p) => {
      done();
      client.setQueryData(qk.passport(pid), p);
      await client.invalidateQueries({ queryKey: qk.project(pid), exact: true });
    },
  });
  const reject = useMutation({
    mutationFn: () => rejectPassportDraft(pid),
    onSuccess: () => {
      done();
      client.setQueryData<Passport>(qk.passport(pid), (p) => (p ? { ...p, has_draft: false } : p));
    },
  });
  const busy = accept.isPending || reject.isPending;
  const toggle = (f: PassportField, on: boolean) =>
    setPicked((s) => {
      const next = new Set(s);
      if (on) next.add(f);
      else next.delete(f);
      return next;
    });

  return (
    <section
      aria-labelledby="passport-draft-title"
      data-slot="passport-draft"
      className="flex flex-col gap-3 rounded-md border border-primary/40 bg-primary/5 p-3"
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 id="passport-draft-title" className="m-0 text-sm font-semibold">
          {t("Черновик от модели")}
        </h4>
        <span className="text-xs text-muted-foreground">
          {draft.engine}
          {draft.model ? ` · ${draft.model}` : ""} · {draft.created}
        </span>
      </div>
      {fields.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Модель не предложила изменений полей паспорта.")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="w-8 p-1.5" />
                <th className="p-1.5 font-medium">{t("Поле")}</th>
                <th className="p-1.5 font-medium">{t("Сейчас")}</th>
                <th className="p-1.5 font-medium">{t("Предлагается")}</th>
                <th className="p-1.5 font-medium">{t("Почему")}</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((f) => {
                const prop = draft[f]!;
                const now = show(passport[f]);
                return (
                  <tr key={f} data-draft-field={f} className="border-t border-border align-top">
                    <td className="p-1.5">
                      <Checkbox
                        aria-label={t("Принять: {label}", { label: FIELD_LABEL[f] })}
                        checked={picked.has(f)}
                        onCheckedChange={(v) => toggle(f, v === true)}
                        disabled={busy}
                      />
                    </td>
                    <td className="p-1.5 font-medium">{FIELD_LABEL[f]}</td>
                    <td className="p-1.5 whitespace-pre-wrap text-muted-foreground" data-col="now">
                      {now || "—"}
                    </td>
                    <td className="p-1.5 whitespace-pre-wrap" data-col="proposed">
                      {show(prop.value)}
                    </td>
                    <td className="p-1.5 text-xs text-muted-foreground" data-col="why">
                      {prop.why || "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {draft.done ? (
        <div data-slot="draft-done" className="flex flex-col gap-1 text-sm">
          <p className="m-0 text-xs text-muted-foreground">
            {t("Предлагаемые пункты «Готово, когда» — для .sheberhana/WORKFLOW.md; сервис их не применяет, перенесите сами.")}
            {draft.done.why ? ` ${draft.done.why}` : ""}
          </p>
          <ul className="m-0 list-disc pl-5">
            {draft.done.value.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <InlineError error={accept.error ?? reject.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => accept.mutate()} disabled={busy || picked.size === 0 || fields.length === 0}>
          {accept.isPending ? t("Применяю…") : t("Применить выбранное")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => reject.mutate()} disabled={busy}>
          {reject.isPending ? t("Отклоняю…") : t("Отклонить")}
        </Button>
      </div>
    </section>
  );
}
