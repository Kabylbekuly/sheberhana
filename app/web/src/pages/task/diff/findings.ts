import type { FindingSeverity, LensFinding, LensKey } from "@sheberhana/shared";
import { plural, t } from "@/i18n";

/** Названия линз проверки в интерфейсе. */
export const LENS_LABEL: Record<LensKey, string> = {
  security: "безопасность",
  errors: "ошибки",
  tests: "тесты",
  editor: "редактор",
};

/** Подписи серьёзности находок линз. */
export const SEVERITY_LABEL: Record<FindingSeverity, string> = {
  critical: "критичная",
  major: "серьёзная",
  minor: "мелкая",
};

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  minor: 0,
  major: 1,
  critical: 2,
};

/** Наивысшая серьёзность среди находок; для пустого списка — undefined. */
export function maxSeverity(findings: LensFinding[]): FindingSeverity | undefined {
  let top: FindingSeverity | undefined;
  for (const f of findings) {
    if (top === undefined || SEVERITY_RANK[f.severity] > SEVERITY_RANK[top]) top = f.severity;
  }
  return top;
}

/** Счётчики серьёзных (`critical` + `major`) и мелких (`minor`) находок. */
export function countFindings(findings: LensFinding[]): { serious: number; minor: number } {
  let serious = 0;
  let minor = 0;
  for (const f of findings) {
    if (f.severity === "minor") minor++;
    else serious++;
  }
  return { serious, minor };
}

/** Счётчик над диффом: «линзы: 2 серьёзных, 3 мелких», «линзы: 1 серьёзная», «линзы: находок нет». */
export function findingsSummary(findings: LensFinding[]): string {
  const { serious, minor } = countFindings(findings);
  const parts: string[] = [];
  if (serious > 0) parts.push(`${serious} ${plural(serious, "серьёзная", "серьёзных", "серьёзных")}`);
  if (minor > 0) parts.push(`${minor} ${plural(minor, "мелкая", "мелких", "мелких")}`);
  return parts.length > 0 ? t("линзы: {parts}", { parts: parts.join(", ") }) : t("линзы: находок нет");
}

/** Сгруппировать находки по пути файла. */
export function groupFindingsByPath(findings: LensFinding[]): Map<string, LensFinding[]> {
  const out = new Map<string, LensFinding[]>();
  for (const f of findings) {
    const list = out.get(f.path);
    if (list) list.push(f);
    else out.set(f.path, [f]);
  }
  return out;
}

/** Сгруппировать находки одного файла по номеру строки новой версии. */
export function groupFindingsByLine(findings: LensFinding[]): Map<number, LensFinding[]> {
  const out = new Map<number, LensFinding[]>();
  for (const f of findings) {
    const list = out.get(f.line);
    if (list) list.push(f);
    else out.set(f.line, [f]);
  }
  return out;
}
