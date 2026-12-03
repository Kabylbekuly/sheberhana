import type { Project } from "@sheberhana/shared";
import { leadKbBlock, swarmBlock } from "../planning/prompt.ts";

// Итог чата оркестра → обычный план (вид task): задание техлиду.
// ТЗ и контракт пишутся в подпапку плана `result/`: readPlanDir читает только .md верхнего уровня,
// поэтому эти файлы не становятся задачами и не дают ошибок файлов.

/** Подпапка плана с ТЗ и контрактом. */
export const RESULT_DIR = "result";
export const SPEC_FILE = "SPEC.md";
export const CONTRACT_FILE = "CONTRACT.md";

const GOAL_MAX = 60;

function shortGoal(goal: string): string {
  const one = goal.replace(/\s+/g, " ").trim();
  return one.length > GOAL_MAX ? one.slice(0, GOAL_MAX).trimEnd() : one;
}

/** Заголовок страницы базы знаний с ТЗ оркестра. */
export function specPageTitle(orchestraId: number, goal: string): string {
  return `ТЗ оркестра №${orchestraId}: ${shortGoal(goal)}`;
}

/** Заголовок страницы базы знаний с контрактом оркестра. */
export function contractPageTitle(orchestraId: number, goal: string): string {
  return `Контракт оркестра №${orchestraId}: ${shortGoal(goal)}`;
}

export interface OrchestraPlanPromptInput {
  orchestraId: number;
  goal: string;
  /** Итог обсуждения (build.summary). */
  discussion: string;
  /** Путь к chat.md. */
  chatFile: string;
  project: Project;
  planDir: string;
  sprint: number;
  kb: { dir: string; toc: string } | null;
  parallel: number;
}

/** Задание техлиду: ТЗ и контракт файлами, затем главная задача и подзадачи роя. */
export function orchestraPlanPrompt(o: OrchestraPlanPromptInput): string {
  const { project, planDir, sprint } = o;
  const spec = specPageTitle(o.orchestraId, o.goal);
  const contract = contractPageTitle(o.orchestraId, o.goal);
  const check = project.check.trim() !== "" ? project.check : "не задана";
  const zones = project.conflict_zones.length > 0 ? project.conflict_zones.join(", ") : "не заданы — определи сам";
  const kbBlock = o.kb !== null ? `\n${leadKbBlock(o.kb, `${planDir}/kb`)}\n` : "";
  const swarm = o.parallel > 1 ? `\n${swarmBlock(o.parallel)}\n` : "";
  const discussion = o.discussion.trim() !== "" ? o.discussion.trim() : "(итог не записан — опирайся на chat.md)";
  return `Ты техлид в системе SHEBERHANA. Команда ролей (оркестр №${o.orchestraId}) обсудила работу в чате и подвела итог. Твоя работа — превратить итог в план: ТЗ, контракт, одну главную задачу и подзадачи для исполнителей. Код ты НЕ пишешь и файлы проекта не меняешь — только читаешь.

ЦЕЛЬ ОБСУЖДЕНИЯ:
${o.goal}

ИТОГ ОБСУЖДЕНИЯ:
${discussion}

Полная переписка — ${o.chatFile}. Прочитай её целиком. Решений, которых в чате нет, не придумывай: неясное — в QUESTIONS.md.

Проект «${project.name}», ты в корне его репозитория: ${project.path} (основная ветка ${project.main_branch}).
Команда проверки проекта по умолчанию: ${check}.
Зоны конфликтов проекта (файлы, которые меняет одна задача за раз): ${zones}.

Твой результат — ТОЛЬКО файлы в папке плана ${planDir}. Больше нигде ничего не создавай и не меняй. Команд доски у тебя нет.
Сначала прочитай:
- ${planDir}/BOARD.md — задачи, которые уже есть в проекте: не занимай их ID;
- ${planDir}/TEMPLATE.md — образец файла задачи;
- ${o.chatFile} и итог выше;
- в репозитории: CLAUDE.md, README и папку docs, если они есть.
${kbBlock}
Что написать, по порядку:
1. ${planDir}/${RESULT_DIR}/${SPEC_FILE} — ТЗ: что нужно пользователям, принятые решения, границы (что не входит). Только то, что решено в чате.
2. ${planDir}/${RESULT_DIR}/${CONTRACT_FILE} — контракт: поля, таблицы, API, примеры ответов, по которым фронтенд делает заглушки.
   Эти два файла станут страницами базы знаний «${spec}» и «${contract}».
3. Ровно ОДНУ главную задачу — файл ${planDir}/<ID>.md по образцу TEMPLATE.md: цель, контекст, что сделать, критерии готовности (каждый — строкой \`- [ ] …\`), scope, сложность, зависимости. Поля parent у главной нет.
4. 2–8 подзадач, каждая отдельным файлом по тому же образцу с полем \`parent: <ID главной задачи>\`. Бэкенд и фронтенд не пересекаются по scope и зависят только от контракта. В разделе «Контекст» каждой подзадачи обязательны ссылки [[${spec}]] и [[${contract}]].
ID: SPR-${sprint}-<ОБЛАСТЬ>-<ГЛАГОЛ_ОБЪЕКТ> (латиница, заглавные буквы, цифры и «_»), номер спринта ${sprint}.
Поля шапки:
- title — заголовок одной строкой; priority — P0..P3;
- scope — точные пути через запятую (папка целиком — \`путь/**\`); для задачи без файлов — «-»;
- depends_on — ID задач, которые должны быть сделаны раньше;
- check — оставь пустым; complexity — easy, normal или hard;
- estimate — целые минуты работы одного исполнителя; задача дольше 15 минут — режь;
- model и engine оставь пустыми;
- parent — только у подзадач.
Каждая подзадача пишет тесты на своё поведение. Шаги для глаз пиши так: «глазами проверит владелец после слияния: …».
${swarm}
В конце запиши:
- ${planDir}/SUMMARY.md — первой строкой \`title: <короткое название плана: до 60 символов, по-русски>\`, дальше коротко: что вошло в ТЗ и контракт; список задач (ID, заголовок, сложность).
- ${planDir}/QUESTIONS.md — что в итоге обсуждения неясно (по одному вопросу на строку); неясного нет — файл не создавай.
Потом просто заверши работу.
`;
}
