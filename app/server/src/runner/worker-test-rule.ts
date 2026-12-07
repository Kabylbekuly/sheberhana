/**
 * Правило о точечных тестах для задания исполнителя: весь набор агент сам не гоняет — его прогоняет CI,
 * а done проверит связанные. check:related называется, только если проверка проекта его упоминает.
 */
export function targetedTestsRule(check: string): string {
  const related = check.includes("check:related") ? " или npm run check:related" : "";
  return `- проверяй себя тестовыми файлами рядом с изменёнными (node --test app/server/test/<файл>.test.ts, npx vitest run <файл>)${related}; весь набор (npm test без файла) не запускай: его прогоняет GitHub CI, а done сам проверит связанные тесты;`;
}
