import { useId, useState, type ReactNode } from "react";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon, PlusIcon, Trash2Icon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ConfirmDialog, IconButton, PromptDialog, SelectField, SwitchField } from "@/components/app";
import type { DisplaySettings, ForceSettings } from "./engine.ts";
import { suggestQuery, type QueryVocab } from "./query.ts";
import {
  COLLECT_HINT,
  COLLECT_KEYS,
  COLLECT_LABEL,
  COLOR_LABEL,
  GROUP_COLORS,
  GROUP_PRESET_LABEL,
  RANGES,
  isBuiltin,
  moveRule,
  type CollectKey,
  type GraphSettings,
  type GraphView,
  type GroupPreset,
  type GroupRule,
} from "./settings.ts";

export interface GraphPanelProps {
  settings: GraphSettings;
  onChange: (next: GraphSettings) => void;
  /** Действующие правила групп: готовый набор, разложенный по графу, или свои. */
  rules: readonly GroupRule[];
  /** Значения для подсказок запроса. */
  vocab: QueryVocab;
  /** Что в запросе фильтра не понято. */
  hints: readonly string[];
  views: readonly GraphView[];
  viewName: string;
  /** Настройки отличаются от сохранённого вида. */
  dirty: boolean;
  onPickView: (name: string) => void;
  /** Перезаписать текущий свой вид. */
  onSave: () => void;
  /** Сохранить под именем; возвращает текст ошибки или `null`. */
  onSaveAs: (name: string) => string | null;
  onDelete: () => void;
  /** Вернуть настройки сохранённого вида. */
  onRevert: () => void;
}

type SectionId = "filters" | "collect" | "groups" | "display" | "forces";

/** Раздел панели: заголовок-кнопка сворачивает и раскрывает содержимое. */
function Section({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  const id = useId();
  return (
    <section className="border-t border-border pt-2">
      <h3 className="m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          className="flex w-full cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1 py-1 text-left text-sm font-medium text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ChevronRightIcon aria-hidden="true" className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
          {title}
        </button>
      </h3>
      <div id={id} hidden={!open} className={cn("flex-col gap-2.5 px-1 pt-2 pb-1", open && "flex")}>
        {open ? children : null}
      </div>
    </section>
  );
}

/** Ползунок с подписью и текущим значением. */
function Slider({
  label,
  value,
  range,
  onChange,
}: {
  label: string;
  value: number;
  range: readonly [number, number, number];
  onChange: (v: number) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id} className="text-xs text-muted-foreground tabular-nums">
          {value}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={range[0]}
        max={range[1]}
        step={range[2]}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-4 w-full cursor-pointer accent-primary"
      />
    </div>
  );
}

const PRESETS: GroupPreset[] = ["status", "area", "milestone"];
const CUSTOM = "custom";
const EMPTY_PRESET: Record<GroupPreset, string> = {
  status: "",
  area: "В графе пока нет задач с областью.",
  milestone: "В проекте пока нет вех: добавьте их в дорожной карте.",
};

/** Панель настроек графа: виды, фильтры, «Собрать по», группы, отображение, силы. */
export function GraphPanel({
  settings,
  onChange,
  rules,
  vocab,
  hints,
  views,
  viewName,
  dirty,
  onPickView,
  onSave,
  onSaveAs,
  onDelete,
  onRevert,
}: GraphPanelProps) {
  const [open, setOpen] = useState<Record<SectionId, boolean>>({
    filters: true,
    collect: true,
    groups: false,
    display: false,
    forces: false,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const toggle = (id: SectionId) => setOpen((o) => ({ ...o, [id]: !o[id] }));
  const section = (id: SectionId) => ({ open: open[id], onToggle: () => toggle(id) });

  const set = (patch: Partial<GraphSettings>) => onChange({ ...settings, ...patch });
  const setDisplay = (patch: Partial<DisplaySettings>) => set({ display: { ...settings.display, ...patch } });
  const setForces = (patch: Partial<ForceSettings>) => set({ forces: { ...settings.forces, ...patch } });
  const setRules = (next: GroupRule[]) => set({ groups: { preset: null, rules: next } });
  const toggleCollect = (key: CollectKey, on: boolean) =>
    set({ collect: COLLECT_KEYS.filter((c) => (c === key ? on : settings.collect.includes(c))) });

  const custom = !isBuiltin(viewName);
  const suggestions = suggestQuery(settings.query, vocab);
  const preset = settings.groups.preset;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <SelectField
          label="Вид"
          size="sm"
          value={viewName}
          onChange={(e) => onPickView(e.target.value)}
          options={views.map((v) => ({ value: v.name, label: v.name }))}
          hint={dirty ? "Вид изменён и не сохранён." : undefined}
        />
        <div className="flex flex-wrap gap-1">
          {custom && dirty ? (
            <Button size="sm" onClick={onSave}>
              Сохранить
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSaveError(null);
              setSaving(true);
            }}
          >
            Сохранить как…
          </Button>
          {dirty ? (
            <Button size="sm" variant="ghost" onClick={onRevert}>
              Отменить изменения
            </Button>
          ) : null}
          {custom ? (
            <Button size="sm" variant="ghost" onClick={() => setDeleting(true)}>
              Удалить
            </Button>
          ) : null}
        </div>
      </div>

      <Section title="Фильтры" {...section("filters")}>
        <div className="flex flex-col gap-1.5">
          <Input
            aria-label="Запрос фильтра"
            placeholder="статус:work -область:WEB текст"
            value={settings.query}
            onChange={(e) => set({ query: e.target.value })}
            autoComplete="off"
            spellCheck={false}
            className="h-7 text-sm"
          />
          {hints.length > 0 ? (
            <ul role="status" aria-label="Замечания к запросу" className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-warning">
              {hints.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
          ) : null}
          {suggestions.length > 0 ? (
            <ul aria-label="Подсказки запроса" className="m-0 flex list-none flex-wrap gap-1 p-0">
              {suggestions.map((s) => (
                <li key={s.label}>
                  <button
                    type="button"
                    onClick={() => set({ query: s.text })}
                    className="cursor-pointer rounded-md border border-border bg-transparent px-1.5 py-0.5 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {s.label}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="m-0 text-xs text-muted-foreground">Условия через пробел — «и»; минус перед условием — «не».</p>
        </div>
        <SwitchField label="Несвязанные" checked={settings.orphans} onCheckedChange={(on) => set({ orphans: on })} />
        <SwitchField label="Влитые" checked={settings.merged} onCheckedChange={(on) => set({ merged: on })} />
        <SwitchField label="Призраки" hint="пустые ссылки [[…]]" checked={settings.ghosts} onCheckedChange={(on) => set({ ghosts: on })} />
      </Section>

      <Section title="Собрать по" {...section("collect")}>
        {COLLECT_KEYS.map((key) => (
          <SwitchField
            key={key}
            label={COLLECT_LABEL[key]}
            hint={COLLECT_HINT[key]}
            checked={settings.collect.includes(key)}
            onCheckedChange={(on) => toggleCollect(key, on)}
          />
        ))}
      </Section>

      <Section title="Группы" {...section("groups")}>
        <NativeSelect
          aria-label="Набор групп"
          size="sm"
          value={preset ?? CUSTOM}
          onChange={(e) => {
            const v = e.target.value;
            if (v === CUSTOM) setRules([...rules]);
            else set({ groups: { preset: v as GroupPreset, rules: [] } });
          }}
        >
          {PRESETS.map((p) => (
            <NativeSelectOption key={p} value={p}>
              {GROUP_PRESET_LABEL[p]}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value={CUSTOM}>Свои правила</NativeSelectOption>
        </NativeSelect>
        {rules.length === 0 ? (
          <p className="m-0 text-xs text-muted-foreground">
            {preset === null ? "Правил нет: узлы красятся по виду." : EMPTY_PRESET[preset]}
          </p>
        ) : (
          <ol aria-label="Правила групп" className="m-0 flex list-none flex-col gap-1.5 p-0">
            {rules.map((r, i) => (
              <li key={i} className="flex flex-col gap-1">
                <div className="flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="size-3 shrink-0 rounded-full border border-border"
                    style={{ background: `var(--color-${r.color})` }}
                  />
                  <Input
                    aria-label={`Запрос правила ${i + 1}`}
                    value={r.query}
                    onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, query: e.target.value } : x)))}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-7 min-w-0 flex-1 font-mono text-xs"
                  />
                </div>
                <div className="flex items-center gap-1 pl-4">
                  <NativeSelect
                    aria-label={`Цвет правила ${i + 1}`}
                    size="sm"
                    value={r.color}
                    onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}
                  >
                    {(GROUP_COLORS.includes(r.color) ? GROUP_COLORS : [r.color, ...GROUP_COLORS]).map((c) => (
                      <NativeSelectOption key={c} value={c}>
                        {COLOR_LABEL[c] ?? c}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <IconButton
                    label={`Правило ${i + 1} выше`}
                    icon={<ArrowUpIcon />}
                    disabled={i === 0}
                    onClick={() => setRules(moveRule(rules, i, -1))}
                  />
                  <IconButton
                    label={`Правило ${i + 1} ниже`}
                    icon={<ArrowDownIcon />}
                    disabled={i === rules.length - 1}
                    onClick={() => setRules(moveRule(rules, i, 1))}
                  />
                  <IconButton
                    label={`Удалить правило ${i + 1}`}
                    icon={<Trash2Icon />}
                    onClick={() => setRules(rules.filter((_, j) => j !== i))}
                  />
                </div>
              </li>
            ))}
          </ol>
        )}
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => setRules([...rules, { query: "", color: GROUP_COLORS[rules.length % GROUP_COLORS.length]! }])}
        >
          <PlusIcon aria-hidden="true" />
          Добавить правило
        </Button>
        <p className="m-0 text-xs text-muted-foreground">
          Правило выше по списку важнее. Цвета — из темы; бледный на фоне узел получает обводку.
        </p>
      </Section>

      <Section title="Отображение" {...section("display")}>
        <SwitchField
          label="Стрелки"
          hint="у зависимостей задач стрелки есть всегда"
          checked={settings.display.arrows}
          onCheckedChange={(on) => setDisplay({ arrows: on })}
        />
        <Slider
          label="Порог подписей"
          value={settings.display.textFadeThreshold}
          range={RANGES.textFadeThreshold}
          onChange={(v) => setDisplay({ textFadeThreshold: v })}
        />
        <SelectField
          label="Размер узла"
          size="sm"
          value={settings.display.sizeBy}
          onChange={(e) => setDisplay({ sizeBy: e.target.value === "cost" ? "cost" : "links" })}
          options={[
            { value: "links", label: "по числу связей" },
            { value: "cost", label: "по расходу задачи" },
          ]}
        />
        <Slider
          label="Толщина линий"
          value={settings.display.linkWidth}
          range={RANGES.linkWidth}
          onChange={(v) => setDisplay({ linkWidth: v })}
        />
      </Section>

      <Section title="Силы" {...section("forces")}>
        <Slider label="Центр" value={settings.forces.center} range={RANGES.center} onChange={(v) => setForces({ center: v })} />
        <Slider label="Отталкивание" value={settings.forces.repel} range={RANGES.repel} onChange={(v) => setForces({ repel: v })} />
        <Slider
          label="Притяжение связей"
          value={settings.forces.linkForce}
          range={RANGES.linkForce}
          onChange={(v) => setForces({ linkForce: v })}
        />
        <Slider
          label="Длина связи"
          value={settings.forces.linkDistance}
          range={RANGES.linkDistance}
          onChange={(v) => setForces({ linkDistance: v })}
        />
      </Section>

      <PromptDialog
        open={saving}
        title="Сохранить вид"
        label="Название вида"
        required
        confirmLabel="Сохранить"
        error={saveError ?? undefined}
        onConfirm={(name) => {
          const error = onSaveAs(name);
          setSaveError(error);
          if (error === null) setSaving(false);
        }}
        onClose={() => setSaving(false)}
      />
      <ConfirmDialog
        open={deleting}
        title={`Удалить вид «${viewName}»?`}
        text="Настройки вида пропадут; готовые виды останутся."
        confirmLabel="Удалить"
        danger
        onConfirm={() => {
          setDeleting(false);
          onDelete();
        }}
        onClose={() => setDeleting(false)}
      />
    </div>
  );
}
