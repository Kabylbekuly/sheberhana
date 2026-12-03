import type { Passport, PassportField, ProjectLink, UpdateProject } from "@sheberhana/shared";
import { parseTime } from "../../format.ts";

/** Порог давности: влито больше стольких задач с правки паспорта — подсказать обновить. */
export const STALE_MERGED = 20;

export function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const dd = n % 100;
  if (d === 1 && dd !== 11) return one;
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return few;
  return many;
}

/** «3 дня назад», «5 ч назад», «только что». */
export function since(time: string, now: Date = new Date()): string {
  const t = parseTime(time).getTime();
  if (Number.isNaN(t)) return time;
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000));
  if (s < 90) return "только что";
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч назад`;
  const d = Math.floor(s / 86400);
  return `${d} ${plural(d, "день", "дня", "дней")} назад`;
}

/** Строка давности: «изменён 3 дня назад · влито 24 задачи с тех пор». */
export function freshnessText(p: Passport, now?: Date): string {
  const n = p.freshness.merged_since;
  const merged = `влито ${n} ${plural(n, "задача", "задачи", "задач")}`;
  return p.freshness.updated === null
    ? `ещё не правился · ${merged} всего`
    : `изменён ${since(p.freshness.updated, now)} · ${merged} с тех пор`;
}

/** Паспорт пуст: ни описания, ни стека, ни цели, ни правил, ни ссылок. */
export function isEmptyPassport(p: Passport): boolean {
  return !p.description.trim() && p.stack.length === 0 && !p.goal.trim() && !p.rules.trim() && p.links.length === 0;
}

export function isStale(p: Passport): boolean {
  return isEmptyPassport(p) || p.freshness.merged_since > STALE_MERGED;
}

/** Поля, которые правятся на месте. */
export type EditableField = PassportField | "links";

export const FIELD_LABEL: Record<EditableField, string> = {
  description: "Описание",
  stack: "Стек",
  goal: "Текущая цель",
  rules: "Правила",
  links: "Ссылки",
};

/** Текст поля для редактора. */
export function fieldText(p: Pick<Passport, EditableField>, f: EditableField): string {
  if (f === "stack") return p.stack.join(", ");
  if (f === "links") return p.links.map((l) => (l.label === l.url ? l.url : `${l.label} ${l.url}`)).join("\n");
  return p[f];
}

/** Ссылка из строки «Название https://…» или просто «https://…». */
function parseLink(line: string): ProjectLink | string {
  const parts = line.trim().split(/\s+/);
  const url = parts.pop() ?? "";
  if (!/^https?:\/\/\S+$/i.test(url)) return `Строка «${line.trim()}»: в конце нужна ссылка http:// или https://`;
  const label = parts.join(" ").trim() || url;
  return { label, url };
}

/** Тело PATCH проекта из текста редактора; строка — ошибка ввода. */
export function fieldPatch(f: EditableField, text: string): UpdateProject | string {
  if (f === "stack") {
    return {
      stack: text
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  if (f === "links") {
    const links: ProjectLink[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const l = parseLink(line);
      if (typeof l === "string") return l;
      links.push(l);
    }
    return { links };
  }
  return { [f]: text.trim() };
}
