import { ComplexitySchema } from "@sheberhana/shared";
import type { Priority, Task, TaskEvent, TaskStatus } from "@sheberhana/shared";

// Формат файла задачи — как в `cmd_new` из kit/sheber. Модуль чистый: файл пишет исполнитель.

export const DEFAULT_BODY = `## Цель
<!-- Одно-два предложения: что изменится для пользователя и зачем. -->

## Контекст
<!-- Где это в коде, ссылки на макеты/экраны/эндпоинты, что уже известно. -->

## Что сделать
- [ ]

## Критерии готовности
- [ ]

## Как проверить
<!-- Автоматическая проверка — в поле check наверху: одна строка команд, sheber done запускает её сам.
     Здесь — то, что командой не проверить: ручные шаги, что посмотреть глазами. -->

## Итог
<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->`;

export interface ParsedEvent {
  time: string;
  who: string;
  text: string;
}

export interface ParsedTaskFile {
  fields: Record<string, string>;
  body: string;
  events: ParsedEvent[];
}

const SECTION_NAMES = {
  goal: { ru: ["Цель"], en: ["Goal"] },
  criteria: { ru: ["Критерии готовности"], en: ["Done when", "Acceptance criteria", "Definition of done"] },
  summary: { ru: ["Итог"], en: ["Summary", "Result"] },
} as const;

type TaskSection = keyof typeof SECTION_NAMES;

/** Общие имена разделов для разбора файла, DoD и проверки закрытия. */
export function taskSection(line: string): { kind: TaskSection; language: "ru" | "en" } | null {
  if (!line.startsWith("## ")) return null;
  const title = line.slice(3).trim().toLowerCase();
  for (const kind of Object.keys(SECTION_NAMES) as TaskSection[]) {
    for (const language of ["ru", "en"] as const) {
      if (SECTION_NAMES[kind][language].some((name) => name.toLowerCase() === title)) return { kind, language };
    }
  }
  // Сохраняем прежнее распознавание русских заголовков по префиксу.
  if (title.startsWith("критерии")) return { kind: "criteria", language: "ru" };
  if (title.startsWith("итог")) return { kind: "summary", language: "ru" };
  return null;
}

function line(key: string, value: string | number | undefined): string {
  const v = value === undefined ? "" : String(value);
  return v === "" ? `${key}:` : `${key}: ${v}`;
}

export interface TaskRelations {
  parent?: { id: string; title: string };
  children?: { id: string; title: string; status: TaskStatus }[];
  /** Уроки из прошлых возвратов, чьи маски пересекаются со scope (kb/lessons.ts): раздел перед «## Цель». */
  lessons?: { text: string; masks: string[]; count: number }[];
}

/**
 * Раздел «## Уроки по этим файлам»; уроков нет — пусто. Стоит до «## Цель», поэтому parseTaskFile не берёт его
 * в тело задачи: уроки не оседают в описании при закрытии.
 */
export function lessonsSection(lessons: readonly { text: string; masks: string[]; count: number }[]): string[] {
  if (lessons.length === 0) return [];
  return [
    "## Уроки по этим файлам",
    "Прошлые задачи в этих путях возвращали по таким причинам — не наступи на те же грабли:",
    ...lessons.map((l) => `- ${l.text} (${l.masks.join(", ")}${l.count > 1 ? `; повторов: ${l.count}` : ""})`),
    "",
  ];
}

/** Текст пункта чек-листа «- [ ] текст» / «- [x] текст»: null — строка не пункт. */
function checkItem(line: string): { done: boolean; text: string } | null {
  const m = /^- \[([ xX])\] ?(.*)$/.exec(line);
  return m ? { done: m[1] !== " ", text: m[2]!.trim() } : null;
}

/**
 * Пункты определения готовности (WORKFLOW.md, `done:`) в «## Критерии готовности»: недостающие дописываются
 * в конец раздела как «- [ ]». Уже есть (отмечен или нет) — не трогается; повторный вызов ничего не меняет.
 * Раздела нет — он вставляется перед «## Итог» (или в конец тела).
 */
export function withDod(body: string, items: readonly string[]): string {
  const want = items.map((s) => s.trim()).filter((s) => s !== "");
  if (want.length === 0) return body;
  const lines = body.split("\n");
  const start = lines.findIndex((l) => taskSection(l)?.kind === "criteria");
  let end = lines.length;
  if (start >= 0) {
    const next = lines.findIndex((l, k) => k > start && l.startsWith("## "));
    if (next >= 0) end = next;
  }
  const have = new Set<string>();
  if (start >= 0) {
    for (const l of lines.slice(start + 1, end)) {
      const it = checkItem(l);
      if (it) have.add(it.text);
    }
  }
  const add = [...new Set(want)].filter((s) => !have.has(s)).map((s) => `- [ ] ${s}`);
  if (add.length === 0) return body;
  if (start < 0) {
    const itog = lines.findIndex((l) => taskSection(l)?.kind === "summary");
    // В смешанном файле язык первого распознанного заголовка (обычно Goal/Цель).
    const language = lines.map(taskSection).find((section) => section !== null)?.language ?? "ru";
    const section = [`## ${SECTION_NAMES.criteria[language][0]}`, ...add, ""];
    if (itog >= 0) lines.splice(itog, 0, ...section);
    else lines.push(...(lines.length > 0 && lines[lines.length - 1]!.trim() !== "" ? [""] : []), ...section.slice(0, -1));
    return lines.join("\n");
  }
  // пустой шаблонный пункт «- [ ]» без текста заменяется пунктами DoD
  let at = end;
  while (at > start + 1 && lines[at - 1]!.trim() === "") at--;
  if (at > start + 1 && /^- \[ \]\s*$/.test(lines[at - 1]!)) {
    lines.splice(at - 1, 1, ...add);
  } else {
    lines.splice(at, 0, ...add);
  }
  return lines.join("\n");
}

/** Пункты DoD, не отмеченные [x] в «## Критерии готовности» (нет пункта — тоже не отмечен). */
export function dodMissing(body: string, items: readonly string[]): string[] {
  const done = new Set<string>();
  let sec = "";
  for (const l of body.split("\n")) {
    if (l.startsWith("## ")) {
      sec = l;
      continue;
    }
    if (taskSection(sec)?.kind !== "criteria") continue;
    const it = checkItem(l);
    if (it?.done) done.add(it.text);
  }
  return [...new Set(items.map((s) => s.trim()).filter((s) => s !== ""))].filter((s) => !done.has(s));
}

export function renderTaskFile(task: Task, body: string, events: TaskEvent[], rel: TaskRelations = {}): string {
  const head: string[] = [
    line("id", task.id),
    line("title", task.title),
    line("sprint", task.sprint),
    line("area", task.area),
    line("priority", task.priority),
    line("status", task.status),
    line("owner", task.owner),
    line("branch", task.branch),
    line("scope", task.scope.join(", ")),
    line("depends_on", task.depends_on.join(", ")),
    line("check", task.check),
    line("engine", task.engine),
    line("model", task.model),
    line("hold_reason", task.hold_reason),
    line("created", task.created),
    line("updated", task.updated),
  ];
  // Дописываются в конец шапки, только когда есть значение (как set_field).
  if (task.cost > 0) head.push(line("cost", task.cost.toFixed(2)));
  if (task.tokens > 0) head.push(line("tokens", task.tokens));
  if (task.merged) head.push(line("merged", task.merged));
  if (task.reviewer) head.push(line("reviewer", task.reviewer));
  if (task.returns > 0) head.push(line("returns", task.returns));
  if (task.max_turns !== undefined) head.push(line("max_turns", task.max_turns));
  if (task.complexity) head.push(line("complexity", task.complexity));
  if (task.estimate_min !== undefined) head.push(line("estimate", task.estimate_min));
  if (task.parent_id) head.push(line("parent_id", task.parent_id));

  const relLines: string[] = [];
  if (rel.parent) relLines.push(`Подзадача: ${rel.parent.id} — ${rel.parent.title}`, "");
  if (rel.children && rel.children.length > 0) {
    relLines.push("## Подзадачи", ...rel.children.map((c) => `- ${c.id} — ${c.title} (${c.status})`), "");
  }
  relLines.push(...lessonsSection(rel.lessons ?? []));

  const out = [
    "---",
    ...head,
    "---",
    "",
    `# ${task.id} — ${task.title}`,
    "",
    ...relLines,
    body.replace(/\n+$/, ""),
    "",
    "## Журнал",
    // Многострочная запись: продолжения с отступом в два пробела — EVENT_RE их пропускает, формат журнала цел.
    ...events.map((e) => `- ${e.time} · ${e.who} · ${e.text.replace(/\r\n?/g, "\n").split("\n").join("\n  ")}`),
  ];
  return out.join("\n") + "\n";
}

const EVENT_RE = /^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (.*?) · (.*)$/;

export function parseTaskFile(text: string): ParsedTaskFile {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const fields: Record<string, string> = {};
  let i = 0;
  if (lines[0] === "---") {
    for (i = 1; i < lines.length && lines[i] !== "---"; i++) {
      const l = lines[i]!;
      const c = l.indexOf(":");
      if (c <= 0) continue;
      const key = l.slice(0, c);
      if (key in fields) continue; // как get: первое вхождение
      fields[key] = l.slice(c + 1).replace(/^ +/, "");
    }
    i++;
  }
  const rest = lines.slice(i);
  const start = rest.findIndex((l) => taskSection(l)?.kind === "goal");
  const log = rest.findIndex((l) => l === "## Журнал");
  const bodyLines = start < 0 ? [] : rest.slice(start, log < start ? undefined : log);
  // Журнал — до следующего «## »; разделы после него (например «Итог», дописанный в конец файла) идут в конец тела.
  let logEnd = rest.length;
  if (log >= 0) {
    const next = rest.findIndex((l, k) => k > log && l.startsWith("## "));
    if (next >= 0) {
      logEnd = next;
      if (start >= 0 && log > start) bodyLines.push("", ...rest.slice(next));
    }
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === "") bodyLines.pop();

  const events: ParsedEvent[] = [];
  if (log >= 0) {
    for (const l of rest.slice(log + 1, logEnd)) {
      const m = EVENT_RE.exec(l);
      if (m) events.push({ time: m[1]!, who: m[2]!, text: m[3]! });
    }
  }
  return { fields, body: bodyLines.join("\n"), events };
}

function list(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter((x) => x !== "");
}

/** Поле `estimate:` файла задачи: число минут, undefined — не задано (пусто), строка — текст ошибки. */
export function parseEstimate(raw: string | undefined): number | undefined | { error: string } {
  const s = (raw ?? "").trim();
  if (s === "") return undefined;
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s)) || Number(s) < 1) {
    return { error: `неверный estimate «${s}» — нужно целое число минут работы исполнителя, не меньше 1` };
  }
  return Number(s);
}

export function taskFieldsFromFile(fields: Record<string, string>): Partial<Task> {
  const out: Record<string, unknown> = {};
  for (const k of ["id", "title", "area", "branch", "check", "engine", "model", "owner", "hold_reason", "merged", "reviewer", "created", "updated"]) {
    const v = fields[k];
    if (v !== undefined && v !== "") out[k] = v;
  }
  for (const k of ["sprint", "tokens", "returns", "max_turns"]) {
    const v = fields[k];
    if (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v))) out[k] = Math.trunc(Number(v));
  }
  const cost = fields.cost;
  if (cost !== undefined && cost.trim() !== "" && Number.isFinite(Number(cost))) out.cost = Number(cost);
  if (fields.priority) out.priority = fields.priority as Priority;
  if (fields.status) out.status = fields.status as TaskStatus;
  // Неверное или пустое значение — поле не возвращается, задача импортируется без сложности.
  const complexity = ComplexitySchema.safeParse((fields.complexity ?? "").trim());
  if (complexity.success) out.complexity = complexity.data;
  // Оценка: целые минуты ≥ 1; пусто или мусор — поля нет (ошибку про мусор даёт parseEstimate при разборе плана).
  const estimate = parseEstimate(fields.estimate);
  if (typeof estimate === "number") out.estimate_min = estimate;
  if (fields.scope !== undefined) out.scope = list(fields.scope);
  if (fields.depends_on !== undefined) out.depends_on = list(fields.depends_on);
  return out as Partial<Task>;
}
