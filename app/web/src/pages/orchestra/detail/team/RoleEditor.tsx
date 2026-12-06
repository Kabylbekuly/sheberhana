import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OrchestraPhase, OrchestraRole, OrchestraTeamModel, UpdateOrchestraRole } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { ConfirmDialog, InlineError, SelectField, TextAreaField, TextField, notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { deleteOrchestraRole, updateOrchestraRole } from "../../../../api.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { PHASE_LABEL, PHASE_ORDER } from "./team-rules.ts";

export interface RoleEditorProps {
  /** Номер оркестра. */
  orchestraId: number;
  role: OrchestraRole;
  /** Текущая модель роли (по её агенту); нет — не назначена. */
  model: OrchestraTeamModel | null;
  /** Роль сохранена. */
  onSaved?: () => void;
  /** Роль убрана из команды. */
  onRemoved?: () => void;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Редактор роли: инструкция, знания, модель и часть. «Сохранить» отправляет PATCH только с изменённым,
 * «Убрать роль» — после подтверждения DELETE. Показывать, только когда правки разрешены (`canEditTeam`).
 */
export function RoleEditor({ orchestraId, role, model, onSaved, onRemoved }: RoleEditorProps) {
  const qc = useQueryClient();
  const [instruction, setInstruction] = useState(role.instruction);
  const [knowledge, setKnowledge] = useState(role.knowledge);
  const [draft, setDraft] = useState("");
  const [pick, setPick] = useState<OrchestraTeamModel>(model ?? { engine: "", id: "" });
  const [phase, setPhase] = useState<OrchestraPhase>(role.phase);
  const [confirm, setConfirm] = useState(false);

  const refresh = () => void qc.invalidateQueries({ queryKey: ["orchestra", orchestraId] });

  const body: UpdateOrchestraRole = {};
  if (instruction.trim() !== role.instruction.trim()) body.instruction = instruction.trim();
  if (!same(knowledge, role.knowledge)) body.knowledge = knowledge;
  if (phase !== role.phase) body.phase = phase;
  if (pick.engine && pick.id && (pick.engine !== model?.engine || pick.id !== model?.id)) body.model = pick;
  const changed = Object.keys(body).length > 0;
  const valid = instruction.trim() !== "";

  const save = useMutation({
    mutationFn: () => updateOrchestraRole(orchestraId, role.key, body),
    onSuccess: () => {
      refresh();
      notifyOk(t("Роль сохранена"));
      onSaved?.();
    },
    onError: (e) => notifyError(e, t("Роль не сохранена")),
  });
  const remove = useMutation({
    mutationFn: () => deleteOrchestraRole(orchestraId, role.key),
    onSuccess: () => {
      setConfirm(false);
      refresh();
      notifyOk(t("Роль убрана"));
      onRemoved?.();
    },
  });

  const addKnowledge = () => {
    const v = draft.trim();
    if (v && !knowledge.includes(v)) setKnowledge([...knowledge, v]);
    setDraft("");
  };

  return (
    <form
      className="m-0 flex flex-col gap-4"
      aria-label={t("Правка роли «{title}»", { title: role.title })}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && valid && !save.isPending) save.mutate();
      }}
    >
      <TextAreaField
        label={t("Инструкция")}
        rows={8}
        value={instruction}
        error={valid ? undefined : t("Инструкция не может быть пустой")}
        onChange={(e) => setInstruction(e.target.value)}
      />

      <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">{t("Знания")}</legend>
        {knowledge.length === 0 ? <p className="m-0 text-xs text-muted-foreground">{t("Знаний нет")}</p> : null}
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {knowledge.map((k) => (
            <li key={k} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 [overflow-wrap:anywhere]">{k}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t("Убрать знание {item}", { item: k })}
                onClick={() => setKnowledge(knowledge.filter((x) => x !== k))}
              >
                {t("Убрать")}
              </Button>
            </li>
          ))}
        </ul>
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <TextField
              label={t("Новое знание")}
              hint={t("kb:<номер страницы> или путь в проекте")}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addKnowledge();
                }
              }}
            />
          </div>
          <Button type="button" variant="outline" disabled={draft.trim() === ""} onClick={addKnowledge}>
            {t("Добавить знание")}
          </Button>
        </div>
      </fieldset>

      <ModelPicker value={pick} onChange={setPick} />

      <SelectField
        label={t("Часть")}
        value={phase}
        options={PHASE_ORDER.map((p) => ({ value: p, label: PHASE_LABEL[p] }))}
        onValueChange={(v) => setPhase(v as OrchestraPhase)}
      />

      <InlineError error={save.error} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="submit" disabled={!changed || !valid || save.isPending} aria-busy={save.isPending || undefined}>
          {t("Сохранить")}
        </Button>
        <Button type="button" variant="ghost" className="text-destructive" onClick={() => setConfirm(true)}>
          {t("Убрать роль")}
        </Button>
      </div>

      <ConfirmDialog
        open={confirm}
        title={t("Убрать роль «{title}»?", { title: role.title })}
        text={t("Роль пропадёт из команды этой сборки.")}
        confirmLabel={t("Убрать")}
        danger
        busy={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate()}
        onClose={() => {
          setConfirm(false);
          remove.reset();
        }}
      />
    </form>
  );
}
