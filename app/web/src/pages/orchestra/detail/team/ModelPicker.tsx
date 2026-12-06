import { useQuery } from "@tanstack/react-query";
import { engineProvider } from "@sheberhana/shared";
import type { OrchestraTeamModel } from "@sheberhana/shared";

import { SelectField } from "@/components/app";
import { t } from "@/i18n";
import { listEngines, listModels, qk } from "../../../../api.ts";

/** Выбор модели роли: движок и модель этого движка из каталога. */
export function ModelPicker({
  value,
  onChange,
  disabled,
}: {
  value: OrchestraTeamModel;
  onChange: (next: OrchestraTeamModel) => void;
  disabled?: boolean;
}) {
  const engines = useQuery({ queryKey: ["engines"], queryFn: listEngines });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });

  const engineNames = (engines.data ?? []).map((e) => e.name);
  if (value.engine && !engineNames.includes(value.engine)) engineNames.push(value.engine);
  const provider = engineProvider(value.engine);
  const modelIds = (models.data ?? []).filter((m) => m.provider === provider).map((m) => m.model_id);
  if (value.id && !modelIds.includes(value.id)) modelIds.push(value.id);

  const withEmpty = (list: string[]) => [{ value: "", label: t("— выберите —") }, ...list.map((v) => ({ value: v, label: v }))];
  return (
    <div className="grid grid-cols-2 gap-3">
      <SelectField
        label={t("Движок")}
        value={value.engine}
        disabled={disabled}
        options={withEmpty(engineNames)}
        onValueChange={(v) => onChange({ engine: v, id: "" })}
      />
      <SelectField
        label={t("Модель")}
        value={value.id}
        disabled={disabled || !value.engine}
        options={withEmpty(modelIds)}
        onValueChange={(v) => onChange({ engine: value.engine, id: v })}
      />
    </div>
  );
}
