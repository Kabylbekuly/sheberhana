import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentRole, OrchestraPhase, OrchestraTeamModel } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { InlineError, SelectField, TextAreaField, TextField, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { addOrchestraRole } from "../../../../api.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { PHASE_LABEL, PHASE_ORDER, RIGHTS_LABEL } from "./team-rules.ts";

const KEY_RE = /^[a-z][a-z0-9-]*$/i;

/** Форма новой роли: ключ, название, права, часть, инструкция и модель. Ошибки сервиса — под формой. */
export function AddRoleForm({ orchestraId, onAdded }: { orchestraId: number; onAdded?: () => void }) {
  const qc = useQueryClient();
  const [key, setKey] = useState("");
  const [title, setTitle] = useState("");
  const [rights, setRights] = useState<AgentRole>("worker");
  const [phase, setPhase] = useState<OrchestraPhase>("need");
  const [instruction, setInstruction] = useState("");
  const [model, setModel] = useState<OrchestraTeamModel>({ engine: "", id: "" });
  const [touched, setTouched] = useState(false);

  const add = useMutation({
    mutationFn: () =>
      addOrchestraRole(orchestraId, {
        key: key.trim(),
        title: title.trim(),
        rights,
        phase,
        instruction: instruction.trim(),
        model,
        knowledge: [],
        from_role: null,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["orchestra", orchestraId] });
      void qc.invalidateQueries({ queryKey: ["agents"] });
      notifyOk(t("Роль добавлена"));
      onAdded?.();
    },
  });

  const errors = {
    key: !KEY_RE.test(key.trim()) ? t("Латиница, цифры и дефис, начинается с буквы") : undefined,
    title: title.trim() === "" ? t("Укажите название") : undefined,
    instruction: instruction.trim() === "" ? t("Напишите инструкцию") : undefined,
    model: !model.engine || !model.id ? t("Выберите движок и модель") : undefined,
  };
  const invalid = Object.values(errors).some(Boolean);

  function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (invalid || add.isPending) return;
    add.mutate();
  }

  return (
    <form className="m-0 flex flex-col gap-4" aria-label={t("Новая роль")} noValidate onSubmit={submit}>
      <TextField label={t("Ключ")} required value={key} error={touched ? errors.key : undefined} onChange={(e) => setKey(e.target.value)} />
      <TextField label={t("Название")} required value={title} error={touched ? errors.title : undefined} onChange={(e) => setTitle(e.target.value)} />
      <SelectField
        label={t("Вид прав")}
        value={rights}
        options={(Object.keys(RIGHTS_LABEL) as AgentRole[]).map((r) => ({ value: r, label: RIGHTS_LABEL[r] }))}
        onValueChange={(v) => setRights(v as AgentRole)}
      />
      <SelectField
        label={t("Часть")}
        value={phase}
        options={PHASE_ORDER.map((p) => ({ value: p, label: PHASE_LABEL[p] }))}
        onValueChange={(v) => setPhase(v as OrchestraPhase)}
      />
      <TextAreaField
        label={t("Инструкция")}
        required
        rows={6}
        value={instruction}
        error={touched ? errors.instruction : undefined}
        onChange={(e) => setInstruction(e.target.value)}
      />
      <ModelPicker value={model} onChange={setModel} />
      {touched && errors.model ? <p className="m-0 text-xs text-destructive">{errors.model}</p> : null}
      <Button type="submit" disabled={add.isPending} aria-busy={add.isPending || undefined}>
        {t("Добавить роль")}
      </Button>
      <InlineError error={add.error} />
    </form>
  );
}
