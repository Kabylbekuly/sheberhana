import type { DatabaseSync } from "node:sqlite";
import { engineProvider } from "@sheberhana/shared";
import type { KbFillEstimate, KbFillSection, Project } from "@sheberhana/shared";
import { catalogCost, hasPrices } from "../core/budget.ts";
import { getModelByKey } from "../db/agents.ts";

// «Наполнить базу» (план вида kb_fill): задание роли на один раздел базы знаний и оценка цены до запуска.
// Модуль чистый, кроме чтения каталога моделей и прошлых запусков: файлы и запуски — в планировщике.

/** Имя файла предложения раздела в его папке `kb/`. */
export const kbFillFile = (s: KbFillSection) => `${s.key}.md`;

export function kbFillPrompt(o: {
  section: KbFillSection;
  project: Project;
  /** Папка раздела в папке плана: сюда и только сюда можно писать. */
  outDir: string;
  /** Выгрузка базы знаний (только чтение); null — страниц нет. */
  kb: { dir: string; toc: string } | null;
  /** Инструкция роли (`roles.instruction`); пусто — без неё. */
  instruction: string;
}): string {
  const { section, project, outDir, kb, instruction } = o;
  const file = `${outDir}/kb/${kbFillFile(section)}`;
  const existing =
    kb === null
      ? "Страниц в базе знаний пока нет — пиши новую страницу."
      : `Выгрузка базы знаний — ${kb.dir} (только чтение: эти файлы не меняй). Оглавление:
${kb.toc}
Если в выгрузке уже есть страница «${section.title}» (или страница с role: ${section.role} об этом же), скопируй её шапку (строки page и version не трогай) и замени текст — так получится правка, а не вторая страница. Нет такой — новая страница без строки page.`;
  const text = `Ты — роль «${section.role}» в системе SHEBERHANA. Владелец попросил наполнить базу знаний проекта по репозиторию. Твой раздел — «${section.title}»: ${section.about}.

Проект «${project.name}», ты в корне его репозитория: ${project.path} (основная ветка ${project.main_branch}). Репозиторий только читаешь: ничего в нём не создавай и не меняй, веток и коммитов не делай. Команд доски у тебя нет, задачи не пишешь.
Читай то, что относится к разделу: CLAUDE.md, README, docs и код. Пиши только то, что видно в репозитории; чего не знаешь — не выдумывай.

${existing}

Результат — ровно один файл: ${file}. Больше нигде ничего не создавай.
Формат файла:
---
title: ${section.title}
kind: ${section.kind}
role: ${section.role}
sources: <пути репозитория через запятую, из которых написан раздел>
---
## Кратко
два-три предложения: о чём раздел.
## Как устроено
по делу, списками; без пересказа кода построчно.
## Связи
с чем связано, ссылками [[Заголовок страницы]] — «Архитектура», «Данные: схема БД и миграции», «API», «Сайт и экраны», «Сборка и проверки», «Решения (ADR)», «Глоссарий».
## Файлы
ключевые файлы и папки списком «- путь — зачем».
## Изменения
- ${"<дата>"} · ${section.role} · первая версия по репозиторию

Владелец примет или отклонит страницу. Запиши файл и заверши работу.
`;
  return instruction.trim() !== "" ? `${text}\nТВОЯ ИНСТРУКЦИЯ:\n${instruction.trim()}\n` : text;
}

/** Типичный расход одного раздела, токены: оценка по каталогу, пока нет прошлых запусков модели. */
export const KB_FILL_TYPICAL_TOKENS = { input: 50_000, output: 12_000, cache_read: 800_000, cache_write: 80_000 };
/** Сколько последних lead-запусков модели берётся для оценки по истории. */
const HISTORY_RUNS = 20;

const round = (x: number) => Math.round(x * 10000) / 10000;

/**
 * Оценка цены до запуска: средняя цена последних lead-запусков этой модели (history), иначе типичный расход
 * по ценам каталога (catalog), иначе цены нет (none).
 */
export function estimateKbFill(
  db: DatabaseSync,
  o: { engine: string; model: string | null; sections: number; default_budget_usd: number | null },
): KbFillEstimate {
  const base = { engine: o.engine, model: o.model, sections: o.sections, default_budget_usd: o.default_budget_usd };
  const priced = (per: number, source: "history" | "catalog"): KbFillEstimate => ({
    ...base,
    per_section_usd: round(per),
    total_usd: round(per * o.sections),
    source,
  });
  if (o.model !== null) {
    const rows = db
      .prepare(
        `SELECT u.cost_usd AS cost FROM usage u JOIN runs r ON r.id = u.run_id
         WHERE r.role = 'lead' AND r.task_id IS NULL AND r.engine = ? AND r.model = ? AND u.cost_usd > 0
         ORDER BY r.id DESC LIMIT ${HISTORY_RUNS}`,
      )
      .all(o.engine, o.model) as { cost: number }[];
    if (rows.length > 0) return priced(rows.reduce((s, r) => s + Number(r.cost), 0) / rows.length, "history");
    const m = getModelByKey(db, engineProvider(o.engine), o.model);
    if (hasPrices(m)) return priced(catalogCost(KB_FILL_TYPICAL_TOKENS, m), "catalog");
  }
  return { ...base, per_section_usd: null, total_usd: null, source: "none" };
}
