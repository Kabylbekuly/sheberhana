import { COMPLEXITY_LABEL, COMPLEXITY_ORDER, engineProvider } from "@sheberhana/shared";
import type { Complexity, Model, RoutingRules } from "@sheberhana/shared";
import type { ReactNode } from "react";
import { ComplexityBadge, SelectField } from "@/components/app";

export interface RulesEditorProps {
  value: RoutingRules;
  onChange: (next: RoutingRules) => void;
  engines: string[];
  models: Model[];
  /** Подпись варианта «нет правила» для уровня. */
  emptyLabel: (level: Complexity) => string;
  disabled?: boolean;
  /** Подсказка под строкой уровня (итоги экзаменов моделей); без неё строка как раньше. */
  hint?: (level: Complexity, rule: RoutingRules[Complexity]) => ReactNode;
}

function modelsOf(models: Model[], engine: string): string[] {
  const provider = engineProvider(engine);
  return models.filter((m) => m.provider === provider).map((m) => m.model_id);
}

/** Три строки правил: сложность · движок · модель этого движка; пустой движок — правила нет. */
export function RulesEditor({ value, onChange, engines, models, emptyLabel, disabled, hint }: RulesEditorProps) {
  const set = (level: Complexity, rule: RoutingRules[Complexity]) => onChange({ ...value, [level]: rule });

  return (
    <div className="flex flex-col gap-3">
      {COMPLEXITY_ORDER.map((level) => {
        const rule = value[level];
        const engineList = rule && !engines.includes(rule.engine) ? [...engines, rule.engine] : engines;
        const modelList = rule ? modelsOf(models, rule.engine) : [];
        if (rule && !modelList.includes(rule.model)) modelList.push(rule.model);
        const name = COMPLEXITY_LABEL[level];
        const note = hint?.(level, rule);
        return (
          <div key={level} data-level={level} className="grid grid-cols-[7rem_1fr_1fr] items-end gap-x-3 gap-y-1">
            <div className="pb-2">
              <ComplexityBadge level={level} />
            </div>
            <SelectField
              label={`Движок: ${name}`}
              value={rule?.engine ?? ""}
              disabled={disabled}
              options={[{ value: "", label: emptyLabel(level) }, ...engineList.map((e) => ({ value: e, label: e }))]}
              onChange={(e) => {
                const engine = e.target.value;
                if (engine === "") return set(level, null);
                set(level, { engine, model: modelsOf(models, engine)[0] ?? "" });
              }}
            />
            <SelectField
              label={`Модель: ${name}`}
              value={rule?.model ?? ""}
              disabled={disabled || !rule}
              options={
                rule ? modelList.map((m) => ({ value: m, label: m })) : [{ value: "", label: emptyLabel(level) }]
              }
              onChange={(e) => {
                if (rule) set(level, { engine: rule.engine, model: e.target.value });
              }}
            />
            {note ? (
              <div data-slot="rule-hint" className="col-start-2 col-end-4 text-xs text-muted-foreground">
                {note}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
