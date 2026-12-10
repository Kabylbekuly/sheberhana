import type { LensFinding, LensKey } from "@sheberhana/shared";
import { isBlocking } from "./lenses-text.ts";

// Память линз между кругами (журнал помех № 8). Раньше каждый круг смотрел весь дифф заново, не знал прежних
// замечаний и находил новые на коде, который прошлый круг уже видел: задача возвращалась снова и упиралась в предел
// возвратов. Теперь повторный круг знает, какой коммит смотрел прошлый, и замечание строже minor на нетронутых с тех
// пор строках возвращает задачу, только если повторяет прежнее неисправленное замечание, которое исполнитель не
// объяснил в разделе «Известные пределы». Чистые функции: разбор диффа, сдвиг строк, раздел пределов, правило.

/** Кусок диффа `git diff -U0`: [старое начало, старых строк, новое начало, новых строк]. */
export type Hunk = [number, number, number, number];
/** Куски по пути файла новой версии. */
export type DeltaHunks = Map<string, Hunk[]>;

/** На сколько строк находка может отстоять от изменённой строки или от прежнего замечания. */
export const NEAR_LINES = 3;
/** Заголовок раздела файла задачи, где исполнитель объясняет непринятые замечания. */
export const LIMITS_HEADING = "## Известные пределы";
/** Заголовки раздела границ задачи: что сознательно не входит в работу. */
export const OUTSIDE_HEADINGS = ["## Вне задачи", "## Out of scope"] as const;

const cleanPath = (p: string): string => p.replace(/^(?:[ab]\/|\.\/)+/, "");

/** Разбор `git diff -U0`: по каждому файлу новой версии — куски со старыми и новыми диапазонами. */
export function deltaHunks(patch: string): DeltaHunks {
  const out: DeltaHunks = new Map();
  let file: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? null : cleanPath(p.replace(/^"|"$/g, ""));
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const h: Hunk = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      out.set(file, [...(out.get(file) ?? []), h]);
    }
  }
  return out;
}

/** Строка новой версии стоит на изменённых строках или рядом с ними (удаление — между строками s и s+1). */
export function changedNear(delta: DeltaHunks, path: string, line: number): boolean {
  return (delta.get(path) ?? []).some(([, , s, c]) => {
    const to = c > 0 ? s + c - 1 : s + 1;
    return line >= s - NEAR_LINES && line <= to + NEAR_LINES;
  });
}

/** Строка прежней версии → строка новой; саму строку меняли или удалили — null. Файла нет в диффе — не менялся. */
export function mapLine(hunks: Hunk[] | undefined, line: number): number | null {
  let shift = 0;
  for (const [os, oc, , nc] of hunks ?? []) {
    if (oc > 0 && line >= os && line < os + oc) return null;
    // вставка «-os,0» — после строки os; замена — сдвигает строки за собой
    if (oc === 0 ? line > os : line >= os + oc) shift += nc - oc;
  }
  return line + shift;
}

/** Текст раздела тела задачи по одному из заголовков, без комментариев-шаблонов; раздела нет или он пуст — null. */
function sectionText(body: string, headings: readonly string[]): string | null {
  const want = headings.map((h) => h.toLowerCase());
  const lines = body.split("\n");
  const start = lines.findIndex((l) => want.includes(l.trim().toLowerCase()));
  if (start < 0) return null;
  const next = lines.findIndex((l, k) => k > start && l.startsWith("## "));
  const text = lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  return text === "" ? null : text;
}

/** Текст раздела «## Известные пределы» тела задачи без комментариев-шаблонов; раздела нет или он пуст — null. */
export function knownLimits(body: string): string | null {
  return sectionText(body, [LIMITS_HEADING]);
}

/** Текст раздела «## Вне задачи» (границы задачи); раздела нет или он пуст — null. */
export function outOfScope(body: string): string | null {
  return sectionText(body, OUTSIDE_HEADINGS);
}

/** Ссылки «путь:строка» в разделе пределов (у диапазона «путь:12–15» берётся начало). */
export function limitRefs(text: string): { path: string; line: number }[] {
  return [...text.matchAll(/([\w@.\/-]+\.[A-Za-z0-9]+):(\d+)/g)].map((m) => ({ path: cleanPath(m[1]!), line: Number(m[2]) }));
}

/** Ссылка из раздела пределов указывает на замечание: тот же файл (полный путь или его конец) и строка рядом. */
export function refMatches(ref: { path: string; line: number }, f: Pick<LensFinding, "path" | "line">): boolean {
  const samePath = f.path === ref.path || f.path.endsWith(`/${ref.path}`);
  return samePath && Math.abs(f.line - ref.line) <= NEAR_LINES;
}

/** Прежнее замечание глазами нынешнего круга. */
export interface EarlierFinding {
  /** Как было записано в своём круге (строка — в той версии). */
  finding: LensFinding;
  /** Та же строка в нынешней версии; строку с тех пор меняли — null (замечание, видимо, исправляли). */
  line: number | null;
  /** Названо в разделе «Известные пределы». */
  limit: boolean;
}

export interface GuardResult {
  /** Все находки; понижённые — уже minor. */
  findings: LensFinding[];
  /** Понижены: стоят на строках, которые прошлый круг уже видел, и не повторяют прежних замечаний (как были). */
  seen: LensFinding[];
  /** Понижены: повторяют прежнее замечание, которое исполнитель объяснил в «Известных пределах» (как были). */
  limited: LensFinding[];
}

/**
 * Правило повторного круга. Находка строже minor (кроме critical) у линзы с прошлым кругом остаётся блокирующей, если
 * стоит на строках, изменённых с прошлого круга этой линзы (delta), или повторяет прежнее блокирующее замечание на
 * нетронутых строках, не названное в «Известных пределах». Иначе — minor: этот код прошлый круг уже видел (seen) или
 * исполнитель объяснил, почему не исправляет (limited). Линза без прошлого круга (нет в delta) — как раньше.
 */
export function guardFindings(
  findings: LensFinding[],
  o: { delta: ReadonlyMap<LensKey, DeltaHunks>; earlier: EarlierFinding[] },
): GuardResult {
  const seen: LensFinding[] = [];
  const limited: LensFinding[] = [];
  const out = findings.map((f) => {
    if (!isBlocking(f) || f.severity === "critical") return f;
    const delta = o.delta.get(f.lens);
    if (!delta || changedNear(delta, f.path, f.line)) return f;
    const same = o.earlier.filter(
      (e) => isBlocking(e.finding) && e.finding.lens === f.lens && e.finding.path === f.path && e.line !== null && Math.abs(e.line - f.line) <= NEAR_LINES,
    );
    if (same.length > 0 && !same.every((e) => e.limit)) return f;
    (same.length > 0 ? limited : seen).push(f);
    return { ...f, severity: "minor" as const };
  });
  return { findings: out, seen, limited };
}

export interface BoundaryResult {
  /** Все находки; исключённые — уже minor. */
  findings: LensFinding[];
  /** Исключены из причин возврата: названы «путь:строка» в границах задачи (как были, с названием раздела). */
  excluded: { finding: LensFinding; source: string }[];
}

/**
 * Границы задачи («Известные пределы» и «Вне задачи»). Находка major, чей путь и строка названы ссылкой «путь:строка»
 * в одном из разделов, не причина возврата: понижается до minor и остаётся в отчёте. Одно упоминание файла без строки
 * ничего не исключает. Critical не исключается никогда (решение владельца: blocker держит слияние и в границах).
 */
export function applyBoundaries(findings: LensFinding[], o: { limits: string | null; outside: string | null }): BoundaryResult {
  const sources = [
    { name: "Известные пределы", refs: o.limits ? limitRefs(o.limits) : [] },
    { name: "Вне задачи", refs: o.outside ? limitRefs(o.outside) : [] },
  ];
  const excluded: BoundaryResult["excluded"] = [];
  const out = findings.map((f) => {
    if (f.severity !== "major") return f;
    const hit = sources.find((s) => s.refs.some((r) => refMatches(r, f)));
    if (!hit) return f;
    excluded.push({ finding: f, source: hit.name });
    return { ...f, severity: "minor" as const };
  });
  return { findings: out, excluded };
}
