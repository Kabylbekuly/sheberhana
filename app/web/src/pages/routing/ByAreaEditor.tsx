import { engineProvider } from "@sheberhana/shared";
import type { ByArea, Model } from "@sheberhana/shared";
import { SelectField, TextField } from "@/components/app";
import { t } from "@/i18n";
import { Button } from "@/components/ui/button";

/** Области по умолчанию для подсказки ввода. */
export const AREA_SUGGESTIONS = ["SERVER", "WEB", "DOCS", "ENGINES"];

const AREA_RE = /^[A-Z][A-Z0-9_]*$/;

export interface AreaRuleRow {
  key: number;
  area: string;
  engine: string;
  model: string;
}

export function rowsOfByArea(map: ByArea | undefined): AreaRuleRow[] {
  return Object.entries(map ?? {}).map(([area, rule], i) => ({ key: i, area, engine: rule.engine, model: rule.model }));
}

/** Ошибка таблицы или null; пустая область, повтор, нет движка или модели — ошибка. */
export function byAreaError(rows: AreaRuleRow[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const area = r.area.trim().toUpperCase();
    if (!AREA_RE.test(area)) return t("Вид работы «{area}»: латиница в верхнем регистре, цифры и _, начинается с буквы", { area });
    if (seen.has(area)) return t("Вид работы {area} указан дважды", { area });
    if (!r.engine || !r.model) return t("Для вида работы {area} выберите движок и модель", { area });
    seen.add(area);
  }
  return null;
}

/**
 * Тело для сохранения: нет строк и таблицы не было — поле опускается (страница как раньше);
 * строки убрали — пустая таблица, чтобы сервис её очистил.
 */
export function byAreaBody(rows: AreaRuleRow[], hadTable: boolean): { by_area?: ByArea } {
  if (rows.length === 0) return hadTable ? { by_area: {} } : {};
  return { by_area: Object.fromEntries(rows.map((r) => [r.area.trim().toUpperCase(), { engine: r.engine, model: r.model }])) };
}

function modelsOf(models: Model[], engine: string): string[] {
  const provider = engineProvider(engine);
  return models.filter((m) => m.provider === provider).map((m) => m.model_id);
}

export interface ByAreaEditorProps {
  rows: AreaRuleRow[];
  onChange: (next: AreaRuleRow[]) => void;
  engines: string[];
  models: Model[];
  /** Области задач проекта для подсказки; нет — общий список. */
  areas?: string[];
  disabled?: boolean;
  error?: string;
  idPrefix: string;
}

/** Таблица «Вид работы → движок и модель»: правило области сильнее правила сложности. */
export function ByAreaEditor({ rows, onChange, engines, models, areas, disabled, error, idPrefix }: ByAreaEditorProps) {
  const listId = `${idPrefix}-areas`;
  const suggestions = [...new Set([...(areas ?? []), ...AREA_SUGGESTIONS])];
  const setRow = (key: number, patch: Partial<AreaRuleRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const nextKey = rows.reduce((m, r) => Math.max(m, r.key + 1), 0);

  return (
    <section aria-label={t("Модель по виду работы")} className="flex flex-col gap-2">
      <h4 className="m-0 text-ui">{t("Вид работы")}</h4>
      <p className="m-0 text-xs text-muted-foreground">
        {t("Правило вида работы сильнее правила сложности, кроме повышения после возвратов.")}
      </p>
      <datalist id={listId}>
        {suggestions.map((a) => (
          <option key={a} value={a} />
        ))}
      </datalist>
      {rows.length === 0 ? <p className="m-0 text-xs text-muted-foreground">{t("Таблица пуста: модель выбирается по сложности.")}</p> : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map((r) => {
          const engineList = r.engine && !engines.includes(r.engine) ? [...engines, r.engine] : engines;
          const modelList = r.engine ? modelsOf(models, r.engine) : [];
          if (r.model && !modelList.includes(r.model)) modelList.push(r.model);
          const name = r.area || t("области");
          return (
            <li key={r.key} className="flex flex-wrap items-end gap-2">
              <TextField
                label={t("Вид работы")}
                list={listId}
                value={r.area}
                disabled={disabled}
                className="w-40"
                onChange={(e) => setRow(r.key, { area: e.target.value.toUpperCase() })}
              />
              <SelectField
                label={t("Движок вида работы {name}", { name })}
                value={r.engine}
                disabled={disabled}
                options={[{ value: "", label: t("— выберите движок —") }, ...engineList.map((e) => ({ value: e, label: e }))]}
                onValueChange={(v) => {
                  const engine = v;
                  setRow(r.key, { engine, model: engine ? (modelsOf(models, engine)[0] ?? "") : "" });
                }}
              />
              <SelectField
                label={t("Модель вида работы {name}", { name })}
                value={r.model}
                disabled={disabled || !r.engine}
                options={r.engine ? modelList.map((m) => ({ value: m, label: m })) : [{ value: "", label: t("— сначала движок —") }]}
                onValueChange={(v) => setRow(r.key, { model: v })}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={t("Убрать вид работы {area}", { area: r.area })}
                onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
              >
                {t("Убрать")}
              </Button>
            </li>
          );
        })}
      </ul>
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => onChange([...rows, { key: nextKey, area: "", engine: engines[0] ?? "", model: modelsOf(models, engines[0] ?? "")[0] ?? "" }])}
        >
          {t("Добавить вид работы")}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
