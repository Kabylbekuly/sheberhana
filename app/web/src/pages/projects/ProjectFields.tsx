import { useState, type ReactNode } from "react";
import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, PlusIcon, XIcon } from "lucide-react";
import {
  COMPLEXITY_LABEL,
  DEFAULT_REVIEW_LENSES,
  DEFAULT_REVIEW_LENSES_FROM,
  LensKeySchema,
  MAX_RUNNERS_MAX,
  MAX_RUNNERS_MIN,
  PROJECT_LINKS_MAX,
  PROJECT_STACK_MAX,
  ProjectSchema,
  projectProfile,
} from "@sheberhana/shared";
import type { Complexity, LensKey, Project, ProjectLink, ProjectPreview } from "@sheberhana/shared";
import { CheckboxField, IconButton, SelectField, SwitchField, TextAreaField, TextField } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { t, tNodes } from "@/i18n";
import { cn } from "@/lib/utils";
import { CheckTryPanel } from "./CheckTryPanel.tsx";

const ClonePathsSchema = ProjectSchema.shape.clone_paths.unwrap();
const AppendOnlySchema = ProjectSchema.shape.append_only.unwrap();
const PAGE_PATH = /^\/\S*$/;

/** Предпросмотр из полей формы: нет команды — предпросмотра нет (null). */
export function previewFromForm(form: FormState): ProjectPreview | null {
  const command = form.preview_command.trim();
  if (!command) return null;
  const url_path = form.preview_url_path.trim();
  const pages = lines(form.preview_pages);
  return { command, ...(url_path ? { url_path } : {}), ...(pages.length > 0 ? { pages } : {}) };
}

/** Предпросмотр проекта не изменился. */
export function samePreview(a: ProjectPreview | null | undefined, b: ProjectPreview | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

const LENS_OPTIONS: { key: LensKey; label: string }[] = [
  { key: "security", label: t("Безопасность") },
  { key: "errors", label: t("Ошибки") },
  { key: "tests", label: t("Тесты") },
];

const LENS_FROM_OPTIONS: { value: Complexity; label: string }[] = [
  { value: "normal", label: t(COMPLEXITY_LABEL.normal) },
  { value: "hard", label: t(COMPLEXITY_LABEL.hard) },
];

export type MergeMode = NonNullable<Project["merge_mode"]>;

const MERGE_MODE_OPTIONS: { value: MergeMode; label: string }[] = [
  { value: "local", label: t("локально") },
  { value: "pr", label: t("через PR на GitHub") },
];

export interface LinkRow {
  label: string;
  url: string;
}

export interface FormState {
  name: string;
  path: string;
  main_branch: string;
  check: string;
  check_fast: string;
  merge_check: string;
  setup: string;
  clone_paths: string;
  /** Файлы «только дописывать» — по одному пути в строке: пересечение по ним не мешает брать задачи разом. */
  append_only: string;
  /** Предпросмотр задачи: команда dev-сервера (с `{port}`), путь страницы, пути страниц для снимков (по одному в строке). */
  preview_command: string;
  preview_url_path: string;
  preview_pages: string;
  conflict_zones: string;
  commands: string;
  review: boolean;
  review_lenses: LensKey[];
  review_lenses_from: Complexity;
  merge_mode: MergeMode;
  auto_merge: boolean;
  auto_start: boolean;
  push_after_merge: boolean;
  description: string;
  stack: string[];
  goal: string;
  links: LinkRow[];
  rules: string;
  /** Число в поле ввода; проверяется при сохранении. */
  max_runners: string;
  /** Потолок запуска, $; пусто — без потолка. */
  budget: string;
}

export const EMPTY: FormState = {
  name: "",
  path: "",
  main_branch: "main",
  check: "",
  check_fast: "",
  merge_check: "",
  setup: "",
  clone_paths: "",
  append_only: "",
  preview_command: "",
  preview_url_path: "",
  preview_pages: "",
  conflict_zones: "",
  commands: "",
  review: false,
  review_lenses: [...DEFAULT_REVIEW_LENSES],
  review_lenses_from: DEFAULT_REVIEW_LENSES_FROM,
  merge_mode: "local",
  auto_merge: false,
  auto_start: false,
  push_after_merge: false,
  description: "",
  stack: [],
  goal: "",
  links: [],
  rules: "",
  max_runners: "2",
  budget: "",
};

/** Линзы в каноническом порядке; нет поля — набор по умолчанию, [] — выключены. */
export function normalizeLenses(list: LensKey[] | undefined): LensKey[] {
  if (list === undefined) return [...DEFAULT_REVIEW_LENSES];
  return LensKeySchema.options.filter((k) => list.includes(k));
}

export function fromProject(p: Project): FormState {
  const prof = projectProfile(p);
  return {
    name: p.name,
    path: p.path,
    main_branch: p.main_branch,
    check: p.check,
    check_fast: p.check_fast ?? "",
    merge_check: p.merge_check ?? "",
    setup: p.setup,
    clone_paths: (p.clone_paths ?? []).join("\n"),
    append_only: (p.append_only ?? []).join("\n"),
    preview_command: p.preview?.command ?? "",
    preview_url_path: p.preview?.url_path ?? "",
    preview_pages: (p.preview?.pages ?? []).join("\n"),
    conflict_zones: p.conflict_zones.join("\n"),
    commands: p.commands.join("\n"),
    review: p.review,
    review_lenses: normalizeLenses(p.review_lenses),
    review_lenses_from: p.review_lenses_from ?? DEFAULT_REVIEW_LENSES_FROM,
    merge_mode: p.merge_mode ?? "local",
    auto_merge: p.auto_merge,
    auto_start: p.auto_start ?? false,
    push_after_merge: p.push_after_merge ?? false,
    description: prof.description,
    stack: prof.stack,
    goal: prof.goal,
    links: prof.links.map((l) => ({ ...l })),
    rules: prof.rules,
    max_runners: String(prof.max_runners),
    budget: prof.default_budget_usd === undefined ? "" : String(prof.default_budget_usd),
  };
}

/** Строки без пробелов по краям; пустые отбрасываются. */
export function lines(text: string): string[] {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Ссылки для отправки: пустые строки отброшены, пробелы по краям убраны. */
export function cleanLinks(rows: LinkRow[]): ProjectLink[] {
  return rows
    .map((r) => ({ label: r.label.trim(), url: r.url.trim() }))
    .filter((r) => r.label !== "" || r.url !== "");
}

export function sameLinks(a: ProjectLink[], b: ProjectLink[]): boolean {
  return a.length === b.length && a.every((l, i) => l.label === b[i]!.label && l.url === b[i]!.url);
}

/** Число исполнителей, если в поле целое 1–8; иначе null. */
export function parseRunners(s: string): number | null {
  const text = s.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= MAX_RUNNERS_MIN && n <= MAX_RUNNERS_MAX ? n : null;
}

/** Потолок запуска: undefined — пусто, null — неверное значение. */
export function parseBudget(s: string): number | null | undefined {
  const text = s.trim().replace(",", ".");
  if (text === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// --- разделы

export type SectionId = "about" | "repo" | "check" | "rules" | "work" | "models";

export const SECTIONS: { id: SectionId; title: string }[] = [
  { id: "about", title: t("О проекте") },
  { id: "repo", title: t("Репозиторий") },
  { id: "check", title: t("Проверка и команды") },
  { id: "rules", title: t("Правила для агентов") },
  { id: "work", title: t("Как работать") },
  { id: "models", title: t("Модели") },
];

export function isSection(s: string | null): s is SectionId {
  return SECTIONS.some((x) => x.id === s);
}

export interface FieldErrors {
  name?: string;
  path?: string;
  check?: string;
  check_fast?: string;
  merge_check?: string;
  clone_paths?: string;
  append_only?: string;
  preview_url_path?: string;
  preview_pages?: string;
  /** По номеру строки. */
  links?: Record<number, { label?: string; url?: string }>;
  merge_mode?: string;
  max_runners?: string;
  budget?: string;
}

/** Почему сервис предложил значение поля (пусто — не показывать). */
export type FieldWhy = Partial<Record<keyof FormState, string>>;

/** Проверка перед отправкой. */
export function validate(form: FormState): FieldErrors {
  const next: FieldErrors = {};
  if (!form.name.trim()) next.name = t("Укажите имя проекта");
  if (!form.path.trim().startsWith("/")) next.path = t("Путь должен быть абсолютным — начинаться с «/»");
  if (form.check.trim().includes("\n")) next.check = t("Команда проверки — одна строка");
  if (form.check_fast.trim().includes("\n")) next.check_fast = t("Команда проверки — одна строка");
  if (form.merge_check.trim().includes("\n")) next.merge_check = t("Команда проверки — одна строка");
  const badClone = lines(form.clone_paths).find((p) => !ClonePathsSchema.safeParse([p]).success);
  if (badClone) next.clone_paths = t("«{path}» — нужен относительный путь внутри репозитория", { path: badClone });
  const appendOnly = lines(form.append_only);
  const badAppend = appendOnly.find((p) => !AppendOnlySchema.safeParse([p]).success);
  if (badAppend) next.append_only = t("«{path}» — нужен относительный путь внутри репозитория", { path: badAppend });
  else if (!AppendOnlySchema.safeParse(appendOnly).success) next.append_only = t("Слишком много путей — сократите список");
  if (form.preview_url_path.trim() && !PAGE_PATH.test(form.preview_url_path.trim())) {
    next.preview_url_path = t("Путь страницы начинается с «/», например /projects");
  }
  const badPage = lines(form.preview_pages).find((p) => !PAGE_PATH.test(p));
  if (badPage) next.preview_pages = t("«{path}» — путь страницы должен начинаться с «/»", { path: badPage });
  const links: NonNullable<FieldErrors["links"]> = {};
  form.links.forEach((r, i) => {
    const label = r.label.trim();
    const url = r.url.trim();
    if (!label && !url) return;
    if (!label) links[i] = { label: t("Укажите подпись") };
    else if (!/^https?:\/\/\S+$/i.test(url)) links[i] = { url: t("Адрес должен начинаться с http:// или https://") };
  });
  if (Object.keys(links).length) next.links = links;
  if (parseRunners(form.max_runners) === null) {
    next.max_runners = t("Число исполнителей — целое от {min} до {max}", { min: MAX_RUNNERS_MIN, max: MAX_RUNNERS_MAX });
  }
  if (parseBudget(form.budget) === null) next.budget = t("Потолок — число больше нуля, например 5");
  return next;
}

/** Раздел поля с ошибкой. */
const ERROR_SECTION: Record<keyof FieldErrors, SectionId> = {
  name: "about",
  links: "about",
  path: "repo",
  check: "check",
  check_fast: "check",
  merge_check: "check",
  clone_paths: "check",
  preview_url_path: "check",
  preview_pages: "check",
  merge_mode: "work",
  max_runners: "work",
  append_only: "work",
  budget: "work",
};

/** Первая ошибка в порядке разделов: раздел и id поля для фокуса; null — ошибок нет. */
export function firstError(errors: FieldErrors): { section: SectionId; field: string } | null {
  for (const { id } of SECTIONS) {
    for (const key of Object.keys(errors) as (keyof FieldErrors)[]) {
      if (ERROR_SECTION[key] !== id) continue;
      if (key === "links") {
        const [i, e] = Object.entries(errors.links ?? {})[0] ?? [];
        if (i === undefined) continue;
        return { section: id, field: e?.label ? `pf-link-${i}-label` : `pf-link-${i}-url` };
      }
      if (errors[key]) return { section: id, field: `pf-${key}` };
    }
  }
  return null;
}

type Mark = "ok" | "empty" | "error";

export function sectionMark(id: SectionId, form: FormState, errors: FieldErrors): Mark | null {
  if (id === "models") return null;
  if ((Object.keys(errors) as (keyof FieldErrors)[]).some((k) => errors[k] && ERROR_SECTION[k] === id)) return "error";
  const filled: Record<Exclude<SectionId, "models">, boolean> = {
    about: form.description.trim() !== "",
    repo: form.path.trim() !== "",
    check: form.check.trim() !== "",
    rules: form.rules.trim() !== "",
    work: true,
  };
  return filled[id] ? "ok" : "empty";
}

const MARK_TEXT: Record<Mark, string> = { ok: t("заполнен"), empty: t("пусто"), error: t("есть ошибка") };

/** Навигация по разделам: слева столбцом, на узком экране — полоса вкладок сверху. */
export function SectionNav(props: {
  sections: SectionId[];
  current: SectionId;
  onSelect(id: SectionId): void;
  form: FormState;
  errors: FieldErrors;
}) {
  const { sections, current, onSelect, form, errors } = props;
  return (
    <nav aria-label={t("Разделы настроек")} className="shrink-0 md:w-56">
      <ul className="m-0 flex list-none gap-1 overflow-x-auto p-0 md:flex-col md:overflow-visible">
        {SECTIONS.filter((s) => sections.includes(s.id)).map((s) => {
          const mark = sectionMark(s.id, form, errors);
          return (
            <li key={s.id} className="m-0 shrink-0 p-0">
              <button
                type="button"
                aria-current={s.id === current ? "true" : undefined}
                onClick={() => onSelect(s.id)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  s.id === current ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:bg-accent/50",
                )}
              >
                <span className="min-w-0 flex-1">{s.title}</span>
                {mark ? <MarkIcon mark={mark} /> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function MarkIcon({ mark }: { mark: Mark }) {
  const Icon = mark === "ok" ? CircleCheckIcon : mark === "error" ? CircleAlertIcon : CircleDashedIcon;
  return (
    <span className={cn("flex shrink-0 items-center gap-1 text-xs", mark === "error" ? "text-destructive" : "text-muted-foreground")}>
      <Icon className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{MARK_TEXT[mark]}</span>
    </span>
  );
}

// --- поля

function hint(text: string, why: string | undefined, example?: string): ReactNode {
  return (
    <>
      {text}
      {example ? (
        <>
          {" "}
          {tNodes("Например: {example}.", {
            example: (
              <span key="example" className="font-mono">
                {example}
              </span>
            ),
          })}
        </>
      ) : null}
      {why ? <span className="text-primary"> {t("Предложено: {why}", { why })}</span> : null}
    </>
  );
}

/** Плашки с вводом: Enter добавляет, крестик удаляет. */
function StackInput(props: { value: string[]; onChange(v: string[]): void; hint: ReactNode }) {
  const { value, onChange } = props;
  const [draft, setDraft] = useState("");
  const add = () => {
    const item = draft.trim();
    if (!item) return;
    if (!value.includes(item) && value.length < PROJECT_STACK_MAX) onChange([...value, item]);
    setDraft("");
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="pf-stack">{t("Стек")}</Label>
      <Input
        id="pf-stack"
        value={draft}
        placeholder={t("Например, TypeScript, и Enter")}
        aria-describedby="pf-stack-hint"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          add();
        }}
        onBlur={add}
      />
      {value.length ? (
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {value.map((s) => (
            <li key={s} className="m-0 p-0">
              <Badge variant="secondary" className="gap-1 pr-1">
                {s}
                <button
                  type="button"
                  aria-label={t("Убрать «{item}» из стека", { item: s })}
                  className="rounded-sm outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onChange(value.filter((x) => x !== s))}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <p id="pf-stack-hint" className="m-0 text-xs text-muted-foreground">
        {props.hint}
      </p>
    </div>
  );
}

function LinksEditor(props: {
  value: LinkRow[];
  onChange(v: LinkRow[]): void;
  errors: NonNullable<FieldErrors["links"]> | undefined;
}) {
  const { value, onChange, errors = {} } = props;
  const patch = (i: number, p: Partial<LinkRow>) => onChange(value.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend className="p-0 text-ui font-medium">{t("Ссылки")}</legend>
      {value.map((r, i) => (
        <div key={i} className="grid grid-cols-[1fr_2fr_auto] items-start gap-2">
          <TextField
            id={`pf-link-${i}-label`}
            label={<span className="sr-only">{t("Подпись ссылки {n}", { n: i + 1 })}</span>}
            placeholder={t("Подпись")}
            value={r.label}
            error={errors[i]?.label}
            onChange={(e) => patch(i, { label: e.target.value })}
          />
          <TextField
            id={`pf-link-${i}-url`}
            label={<span className="sr-only">{t("Адрес ссылки {n}", { n: i + 1 })}</span>}
            placeholder="https://…"
            className="font-mono text-xs"
            value={r.url}
            error={errors[i]?.url}
            onChange={(e) => patch(i, { url: e.target.value })}
          />
          <IconButton
            type="button"
            label={t("Удалить ссылку {n}", { n: i + 1 })}
            icon={<XIcon />}
            className="mt-6"
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          />
        </div>
      ))}
      <p className="m-0 text-xs text-muted-foreground">
        {t("Где живёт проект: репозиторий, макеты, документация. Агент увидит их в справке о проекте. Пусто — агент ссылок не знает.")}
      </p>
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={value.length >= PROJECT_LINKS_MAX}
          onClick={() => onChange([...value, { label: "", url: "" }])}
        >
          <PlusIcon aria-hidden="true" />
          {t("Добавить ссылку")}
        </Button>
      </div>
    </fieldset>
  );
}

function Panel({ id, current, title, children }: { id: SectionId; current: SectionId; title: string; children: ReactNode }) {
  return (
    <section hidden={id !== current} aria-labelledby={`pf-sec-${id}`} className="flex flex-col gap-3.5">
      <h3 id={`pf-sec-${id}`} className="m-0 text-ui font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** Разделы формы проекта (кроме «Модели»); неактивные скрыты, но остаются в разметке. */
export function ProjectFields(props: {
  form: FormState;
  onChange<K extends keyof FormState>(key: K, value: FormState[K]): void;
  section: SectionId;
  errors?: FieldErrors;
  why?: FieldWhy;
}) {
  const { form, onChange: set, section, errors = {}, why = {} } = props;
  const toggleLens = (key: LensKey, on: boolean) => {
    const next = LENS_OPTIONS.map((o) => o.key).filter((k) => (k === key ? on : form.review_lenses.includes(k)));
    set("review_lenses", next);
  };
  const lensFromOptions =
    form.review_lenses_from === "easy"
      ? [{ value: "easy", label: t(COMPLEXITY_LABEL.easy) }, ...LENS_FROM_OPTIONS]
      : LENS_FROM_OPTIONS;
  return (
    <div className="flex flex-col gap-4">
      <Panel id="about" current={section} title={t("О проекте")}>
        <TextField
          id="pf-name"
          label={t("Название")}
          required
          value={form.name}
          error={errors.name}
          hint={hint(t("Как проект называется на сайте. Пусто нельзя."), why.name)}
          onChange={(e) => set("name", e.target.value)}
        />
        <TextAreaField
          id="pf-description"
          label={t("Описание")}
          rows={3}
          value={form.description}
          hint={hint(t("Что это за проект и для кого. Пусто — агент узнает о проекте только из кода и задачи."), why.description)}
          onChange={(e) => set("description", e.target.value)}
        />
        <StackInput
          value={form.stack}
          onChange={(v) => set("stack", v)}
          hint={hint(t("Языки и фреймворки. Пусто — агент определит стек сам по файлам."), why.stack)}
        />
        <TextField
          id="pf-goal"
          label={t("Текущая цель")}
          value={form.goal}
          hint={hint(t("К чему идёт проект сейчас. Пусто — агент не знает, что важнее в этом спринте."), why.goal)}
          onChange={(e) => set("goal", e.target.value)}
        />
        <LinksEditor value={form.links} onChange={(v) => set("links", v)} errors={errors.links} />
      </Panel>

      <Panel id="repo" current={section} title={t("Репозиторий")}>
        <TextField
          id="pf-path"
          label={t("Папка")}
          required
          className="font-mono text-xs"
          value={form.path}
          error={errors.path}
          hint={hint(t("Абсолютный путь к корню git-репозитория. Без неё проект не работает."), why.path)}
          onChange={(e) => set("path", e.target.value)}
        />
        <TextField
          id="pf-main_branch"
          label={t("Основная ветка")}
          className="font-mono text-xs"
          value={form.main_branch}
          hint={hint(t("Ветка, в которую вливаются задачи. Пусто — main."), why.main_branch)}
          onChange={(e) => set("main_branch", e.target.value)}
        />
      </Panel>

      <Panel id="check" current={section} title={t("Проверка и команды")}>
        <TextAreaField
          id="pf-check"
          label={t("Проверка (check)")}
          mono
          rows={2}
          value={form.check}
          error={errors.check}
          hint={hint(t("Команда, по которой задача считается рабочей. Пусто — задачи закрываются без проверки."), why.check, "npm test")}
          onChange={(e) => set("check", e.target.value)}
        />
        <TextAreaField
          id="pf-check_fast"
          label={t("Быстрая проверка (у исполнителя)")}
          mono
          rows={2}
          value={form.check_fast}
          error={errors.check_fast}
          hint={t("Пусто — исполнитель гоняет полную проверку.")}
          onChange={(e) => set("check_fast", e.target.value)}
        />
        <TextAreaField
          id="pf-merge_check"
          label={t("Тесты при слиянии")}
          mono
          rows={2}
          value={form.merge_check}
          error={errors.merge_check}
          hint={t("Команда идёт один раз на слитом дереве перед вливанием. Пусто — тесты при слиянии не идут. Пример: {example}", {
            example: "`cd app && npm test`",
          })}
          onChange={(e) => set("merge_check", e.target.value)}
        />
        <TextAreaField
          id="pf-setup"
          label={t("Команда подготовки worktree")}
          mono
          rows={3}
          value={form.setup}
          hint={hint(
            t(
              "Служба запускает её в новой рабочей копии задачи (cwd — корень копии) перед исполнителем; предел 10 минут. Пусто — копия берётся как есть. Ошибка или превышение времени ставит задачу на паузу с хвостом вывода. Открытие и сохранение формы команду не запускают. Команда начинает действовать, когда вы сохранили её сами: проверьте предложение, найденное по проекту. Клонирование папок ниже её не отменяет: если клон не удался или lock-файлы различаются, команда всё равно идёт. Примеры: {examples}",
              { examples: "`npm ci`, `composer install`, `cp /путь/к/проекту/.env .env`" },
            ),
            why.setup,
            "npm ci",
          )}
          onChange={(e) => set("setup", e.target.value)}
        />
        <TextAreaField
          id="pf-clone_paths"
          label={t("Клонировать в рабочую копию")}
          mono
          value={form.clone_paths}
          error={errors.clone_paths}
          hint={t(
            "Папки зависимостей, например node_modules; на macOS копия мгновенная. По одному пути в строке; пусто — ничего не клонировать.",
          )}
          onChange={(e) => set("clone_paths", e.target.value)}
        />
        <TextField
          id="pf-preview_command"
          label={t("Предпросмотр: команда dev-сервера")}
          value={form.preview_command}
          hint={t(
            "Как запустить сайт задачи в её рабочей копии; {port} заменяется выделенным портом, например npm run dev -- --port {port}. Пусто — вкладки «Предпросмотр» у задач нет.",
          )}
          onChange={(e) => set("preview_command", e.target.value)}
        />
        <TextField
          id="pf-preview_url_path"
          label={t("Предпросмотр: путь страницы")}
          value={form.preview_url_path}
          error={errors.preview_url_path}
          hint={t("Какую страницу открывать после адреса, например /projects. Пусто — корень.")}
          onChange={(e) => set("preview_url_path", e.target.value)}
        />
        <TextAreaField
          id="pf-preview_pages"
          label={t("Предпросмотр: страницы для снимков")}
          mono
          value={form.preview_pages}
          error={errors.preview_pages}
          hint={t(
            "Пути страниц, которые снимаются до и после у задач сайта, по одному в строке. Пусто — снимается путь страницы или корень.",
          )}
          onChange={(e) => set("preview_pages", e.target.value)}
        />
        <TextAreaField
          id="pf-commands"
          label={t("Команды для модели")}
          mono
          value={form.commands}
          hint={hint(
            t("Префиксы команд, которые модели можно запускать, по одному в строке. Пусто — только команды движка по умолчанию."),
            why.commands,
            "npm run build",
          )}
          onChange={(e) => set("commands", e.target.value)}
        />
        <CheckTryPanel path={form.path.trim()} check={form.check} />
      </Panel>

      <Panel id="rules" current={section} title={t("Правила для агентов")}>
        <TextAreaField
          id="pf-rules"
          label={t("Правила")}
          rows={6}
          value={form.rules}
          hint={hint(t("Как принято работать: стиль, запреты, что не трогать. Пусто — агент следует только задаче."), why.rules)}
          onChange={(e) => set("rules", e.target.value)}
        />
        <TextAreaField
          id="pf-conflict_zones"
          label={t("Зоны конфликтов")}
          mono
          value={form.conflict_zones}
          hint={hint(
            t("Файлы и папки, которые правят многие задачи, по одной в строке. Пусто — задачи могут идти параллельно везде."),
            why.conflict_zones,
            "package-lock.json",
          )}
          onChange={(e) => set("conflict_zones", e.target.value)}
        />
      </Panel>

      <Panel id="work" current={section} title={t("Как работать")}>
        <SwitchField
          label={t("Проверка второй моделью")}
          checked={form.review}
          hint={t(
            "Когда исполнитель закрывает задачу, она сначала идёт на проверку второй моделью. Выключено — сразу на ваше решение.",
          )}
          onCheckedChange={(v) => set("review", v)}
        />
        <fieldset className="m-0 flex min-w-0 flex-col gap-2.5 rounded-md border border-border p-3">
          <legend className="px-1 text-ui font-medium">{t("Линзы проверки")}</legend>
          <p className="m-0 text-xs text-muted-foreground">
            {form.review_lenses.length === 0
              ? t("Все флажки сняты — линзы проверки выключены.")
              : t("Узкие проверяющие только на чтение перед проверкой или слиянием. Снимите все флажки, чтобы выключить.")}
          </p>
          <div className="flex flex-col gap-2">
            {LENS_OPTIONS.map((l) => (
              <CheckboxField
                key={l.key}
                id={`pf-lens-${l.key}`}
                label={l.label}
                checked={form.review_lenses.includes(l.key)}
                onCheckedChange={(on) => toggleLens(l.key, on)}
              />
            ))}
          </div>
          <SelectField
            id="pf-review_lenses_from"
            label={t("С какой сложности")}
            value={form.review_lenses_from}
            options={lensFromOptions}
            hint={t("На задачах этой сложности и выше запускаются выбранные линзы.")}
            onValueChange={(v) => set("review_lenses_from", v as Complexity)}
          />
        </fieldset>
        <SelectField
          id="pf-merge_mode"
          label={t("Слияние")}
          value={form.merge_mode}
          options={MERGE_MODE_OPTIONS}
          error={errors.merge_mode}
          hint={
            form.merge_mode === "pr"
              ? t(
                  "Ветка отправляется на GitHub, сервис открывает PR и ждёт зелёного CI и одобрения. Нужен установленный и авторизованный gh.",
                )
              : t("Ветка задачи вливается в основную локально в папке репозитория.")
          }
          onValueChange={(v) => set("merge_mode", v as MergeMode)}
        />
        <SwitchField
          label={t("Вливать без владельца")}
          checked={form.auto_merge}
          hint={t("Вливать в основную ветку сразу после «готово». Выключено — каждое слияние подтверждаете вы.")}
          onCheckedChange={(v) => set("auto_merge", v)}
        />
        <SwitchField
          label={t("Синхронизировать с GitHub (origin)")}
          checked={form.push_after_merge}
          hint={t(
            "Перед каждым слиянием сервис подтягивает свежую основную ветку из origin, после — сразу отправляет её туда. Так все видят влитые задачи без ручного git push. Нужен удалённый репозиторий origin и доступ к нему без пароля.",
          )}
          onCheckedChange={(v) => set("push_after_merge", v)}
        />
        <SwitchField
          label={t("Автоплей — проект сам делает задачи из очереди")}
          checked={form.auto_start}
          hint={t(
            "Включено — сервис сам запускает исполнителей на задачи из «Новых», в пределах «Исполнителей одновременно», пока очередь не кончится. Задача без списка файлов не запускается. Выключено — исполнителей запускаете вы. Включить можно и кнопкой «Автоплей» на доске.",
          )}
          onCheckedChange={(v) => set("auto_start", v)}
        />
        <TextField
          id="pf-max_runners"
          label={t("Исполнителей одновременно")}
          type="number"
          min={MAX_RUNNERS_MIN}
          max={MAX_RUNNERS_MAX}
          value={form.max_runners}
          error={errors.max_runners}
          hint={t("Сколько исполнителей работает в проекте разом, от {min} до {max}. Больше — быстрее, но чаще конфликты слияния.", {
            min: MAX_RUNNERS_MIN,
            max: MAX_RUNNERS_MAX,
          })}
          onChange={(e) => set("max_runners", e.target.value)}
        />
        <TextAreaField
          id="pf-append_only"
          label={t("Файлы «только дописывать»")}
          mono
          value={form.append_only}
          error={errors.append_only}
          hint={t(
            "Общие файлы, куда задачи только добавляют строки: список экспортов, журнал, оглавление. Пересечение по ним не мешает брать задачи одновременно — git сводит такие правки сам. По одному пути в строке; пусто — таких файлов нет.",
          )}
          onChange={(e) => set("append_only", e.target.value)}
        />
        <TextField
          id="pf-budget"
          label={t("Потолок запуска по умолчанию, $")}
          inputMode="decimal"
          value={form.budget}
          error={errors.budget}
          hint={t("Сколько можно потратить на один запуск. Пусто — без потолка.")}
          onChange={(e) => set("budget", e.target.value)}
        />
      </Panel>
    </div>
  );
}
