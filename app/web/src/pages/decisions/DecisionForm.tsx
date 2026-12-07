import { useState } from "react";
import type { FormEvent } from "react";
import { XIcon } from "lucide-react";
import type { CreateDecision } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { t } from "@/i18n";

/** Поля решения в форме; область — список путей. */
export interface DecisionValues {
  title: string;
  context: string;
  decision: string;
  alternatives: string;
  consequences: string;
  scope: string[];
}

export const EMPTY_DECISION: DecisionValues = {
  title: "",
  context: "",
  decision: "",
  alternatives: "",
  consequences: "",
  scope: [],
};

export function toCreate(v: DecisionValues): CreateDecision {
  return {
    title: v.title.trim(),
    context: v.context,
    decision: v.decision,
    alternatives: v.alternatives,
    consequences: v.consequences,
    scope: v.scope,
  };
}

function ScopePicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const p = draft.trim();
    if (!p) return;
    if (!value.includes(p)) onChange([...value, p]);
    setDraft("");
  };
  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <legend className="mb-1 p-0 text-sm font-medium">{t("Область (пути)")}</legend>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t("Путь области")}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder="app/server/src/db/"
          className="max-w-sm font-mono"
        />
        <Button type="button" size="sm" variant="outline" onClick={add} disabled={!draft.trim()}>
          {t("Добавить путь")}
        </Button>
      </div>
      {value.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{t("Пусто — решение действует на весь проект.")}</p>
      ) : (
        <ul aria-label={t("Пути области")} className="m-0 flex list-none flex-wrap gap-2 p-0">
          {value.map((p) => (
            <li key={p} className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs">
              <span className="font-mono [overflow-wrap:anywhere]">{p}</span>
              <button
                type="button"
                aria-label={t("Убрать путь {path}", { path: p })}
                className="inline-flex rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => onChange(value.filter((x) => x !== p))}
              >
                <XIcon aria-hidden="true" className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

/** Форма решения (ADR): записать, заменить новым. Новое решение всегда создаётся предложением. */
export function DecisionForm({
  initial,
  submitLabel,
  pending,
  label,
  onSubmit,
  onCancel,
}: {
  initial: DecisionValues;
  submitLabel: string;
  pending: boolean;
  label: string;
  onSubmit: (v: DecisionValues) => void;
  onCancel?: () => void;
}) {
  const [v, setV] = useState(initial);
  const set = <K extends keyof DecisionValues>(k: K, x: DecisionValues[K]) => setV((s) => ({ ...s, [k]: x }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!v.title.trim()) return;
    onSubmit(v);
  };
  return (
    <form onSubmit={submit} aria-label={label} className="flex max-w-3xl flex-col gap-4">
      <Field label={t("Заголовок")}>
        <Input value={v.title} onChange={(e) => set("title", e.target.value)} maxLength={200} required />
      </Field>
      <Field label={t("Контекст")}>
        <Textarea value={v.context} onChange={(e) => set("context", e.target.value)} rows={4} />
      </Field>
      <Field label={t("Решение")}>
        <Textarea value={v.decision} onChange={(e) => set("decision", e.target.value)} rows={4} />
      </Field>
      <Field label={t("Отброшенные варианты")}>
        <Textarea value={v.alternatives} onChange={(e) => set("alternatives", e.target.value)} rows={3} />
      </Field>
      <Field label={t("Последствия")}>
        <Textarea value={v.consequences} onChange={(e) => set("consequences", e.target.value)} rows={3} />
      </Field>
      <ScopePicker value={v.scope} onChange={(s) => set("scope", s)} />
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !v.title.trim()}>
          {submitLabel}
        </Button>
        {onCancel ? (
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t("Отмена")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
