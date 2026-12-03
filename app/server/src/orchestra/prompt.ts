import type { DatabaseSync } from "node:sqlite";
import type { Agent, Model, Role, TaskRating } from "@sheberhana/shared";
import { listActiveAgents, listModels } from "../db/agents.ts";
import { listAllRatings } from "../db/ratings.ts";
import { listRoles } from "../db/roles.ts";
import { kbPromptBlock } from "../kb/export.ts";
import type { KbExport } from "../kb/export.ts";
import type { OrchestraSopDraft } from "@sheberhana/shared";
import { sopPrompt } from "./sop-draft.ts";

// Подсказка оркестру для первого шага: по цели решить, какие нужны роли, и записать team.json.

export const TEAM_FILE = "team.json";

export interface TeamPromptInput {
  kind?: "build" | "idea" | undefined;
  goal: string;
  project: { path: string };
  /** Папка сборки: туда оркестр пишет team.json. */
  dir: string;
  kb: KbExport | null;
  /** Какие движки есть в сервисе. */
  engines: string[];
}

/** Средняя оценка и число оценок по агентам (оценки владельца и проверяющего вместе). */
export function agentRatings(ratings: TaskRating[]): Map<number, { avg: number; count: number }> {
  const sums = new Map<number, { sum: number; count: number }>();
  for (const r of ratings) {
    if (r.agent_id === null) continue;
    const s = sums.get(r.agent_id) ?? { sum: 0, count: 0 };
    s.sum += r.stars;
    s.count += 1;
    sums.set(r.agent_id, s);
  }
  return new Map([...sums].map(([id, s]) => [id, { avg: Math.round((s.sum / s.count) * 10) / 10, count: s.count }]));
}

function rolesBlock(roles: Role[]): string {
  if (roles.length === 0) return "Справочник ролей пуст — придумывай роли сам (from_role: null).";
  return roles
    .map((r) => `- ${r.key} — ${r.title} (права: ${r.rights})${r.summary ? `: ${r.summary}` : ""}`)
    .join("\n");
}

function agentsBlock(agents: Agent[], ratings: Map<number, { avg: number; count: number }>): string {
  if (agents.length === 0) return "Агентов пока нет.";
  return agents
    .map((a) => {
      const r = ratings.get(a.id);
      const stars = r ? `оценка ${r.avg} из 5 (${r.count})` : "без оценок";
      return `- ${a.name}: права ${a.role}, ${a.engine}${a.model ? ` / ${a.model}` : ""}${a.level ? `, ${a.level}` : ""}, ${stars}`;
    })
    .join("\n");
}

function modelsBlock(models: Model[]): string {
  const usable = models.filter((m) => m.connection === "cli");
  if (usable.length === 0) return "Каталог моделей пуст.";
  return usable
    .map((m) => {
      const price = `$${m.price_input}/$${m.price_output} за млн токенов`;
      return `- движок ${m.engine ?? m.provider}, id ${m.model_id}${m.name ? ` (${m.name})` : ""}${m.tier ? `, класс ${m.tier}` : ""}, ${price}`;
    })
    .join("\n");
}

export interface NextPromptInput {
  kind?: "build" | "idea" | undefined;
  goal: string;
  round: number;
  /** Часть чата: «что нужно» или «как сделать». */
  phase: "need" | "build";
  chatFile: string;
  /** Куда писать next-<раунд>.json. */
  nextFile: string;
  dir: string;
  project: { path: string };
  roles: { key: string; title: string; phase: string }[];
  maxRounds: number;
  sopDraft?: OrchestraSopDraft;
}

/** Задание модератору раунда: кому дать слово или закончить часть. */
export function nextPrompt(input: NextPromptInput): string {
  if (input.kind === "idea") return [
    "Ты — ведущий мозгового штурма. Обсуждаем идею одной частью need, без кода, плана задач и роя.",
    `Цель: ${input.goal.trim()}. Сейчас раунд ${input.round} из ${input.maxRounds}.`,
    `Прочитай весь чат ${input.chatFile}. Роли отвечают друг другу: проверяют аргументы, предлагают варианты, задают вопросы владельцу.`,
    "В первом круге должны высказаться все роли, не больше трёх за раз. Затем выбирай роли для взаимных ответов.",
    ...input.roles.map((r) => `- ${r.key} — ${r.title}`),
    `Запиши JSON-файл ${input.nextFile}: {"speakers":[{"role":"ключ роли","about":"о чём говорить"}]} (1–3 роли) или {"phase_done":{"summary":"Markdown итог"}}.`,
    "Итог обязан содержать разделы ## Суть, ## За, ## Против, ## Идеи (каждая: берём / потом / нет с причиной), ## Открытые вопросы, ## Вывод (делать / не делать / сначала проверить — и что именно).",
    `Файлы проекта (${input.project.path}) — только чтение; писать можно только в ${input.dir}.`,
  ].join("\n");
  const need = input.phase === "need";
  return [
    "Ты — оркестр, модератор чата ролей. Сам ничего не делаешь: решаешь, кому дать слово в этом раунде.",
    "",
    `Цель: ${input.goal.trim()}`,
    `Сейчас раунд ${input.round} из ${input.maxRounds}. Часть чата: ${need ? "«что нужно»" : "«как сделать»"}.`,
    need
      ? "В этой части говорят только роли «что нужно» (phase: need): выясняют, что именно нужно владельцу и пользователям."
      : "В этой части говорят только роли «как сделать» (phase: build): они видят всё, что сказано раньше, и решают, как это сделать.",
    "",
    `Весь чат — в файле ${input.chatFile}. Прочитай его целиком. Файлы проекта (${input.project.path}) — только чтение; писать можно только в ${input.dir}.`,
    "",
    "Роли этой части (давай слово только им):",
    ...(input.sopDraft ? [sopPrompt(input.sopDraft), "Собирай ACK всех ролей по текущему черновику; после OBJECTION дай проверить исправленный раздел заново."] : []),
    ...input.roles.map((r) => `- ${r.key} — ${r.title}`),
    "",
    `Запиши JSON-файл ${input.nextFile} и больше ничего не пиши. Одно из двух:`,
    `- слово: {"speakers": [{"role": "ключ роли", "about": "о чём ей говорить"}]} — от одной до трёх ролей, они ответят одновременно;`,
    `- часть закончена: {"phase_done": {"summary": "итог части: что решили, что осталось открытым"}}.`,
    need
      ? "Заканчивай часть, когда понятно, что нужно, или остались только вопросы к владельцу."
      : "Заканчивай часть, когда решения приняты, поручения розданы и открытые вопросы названы.",
  ].join("\n");
}

/** Текст задания: цель, база знаний, справочник ролей, агенты с оценками, каталог моделей, формат team.json. */
export function teamPrompt(db: DatabaseSync, input: TeamPromptInput): string {
  const file = `${input.dir}/${TEAM_FILE}`;
  return [
    "Ты — оркестр: собираешь команду ролей под цель владельца. Сам код и задачи ты не делаешь.",
    "",
    "## Цель",
    input.goal.trim(),
    "",
    `Файлы проекта (${input.project.path}) — только чтение; писать можно только в ${input.dir}.`,
    ...(input.kb ? ["", kbPromptBlock(input.kb)] : []),
    "",
    "## Как подбирать роли",
    ...(input.kind === "idea" ? [
      "Обязательны Аналитик (analyst): хорошая или плохая идея, спрос, конкуренты, риски; Генератор идей (ideas): что добавить, варианты, необычные ходы; Скептик (skeptic): слабые места, кто платит, чем заменят.",
      "Можно добавить до двух ролей по теме: Повар, Покупатель, Техлид для грубой оценки объёма. Все роли только phase: need, rights: worker. Без build/curate/review, кода и роя.",
    ] : [
    "Сначала роли «что нужно» (phase: need) — кто будет пользоваться результатом: контент-менеджер, редактор, аналитик и т. п.",
    "Затем роли «как сделать» (phase: build) — техлид, бэкенд, фронтенд, дизайнер и т. п.",
    "Затем куратор (phase: curate) — обычно техлид, и проверяющий (phase: review) — обычно девлид.",
    "Нужна минимум одна роль need и одна build. Бери только те роли, без которых цель не сделать.",
    ]),
    "Каждой роли напиши инструкцию именно под эту цель и выбери модель: сильнее — там, где цена ошибки выше.",
    "",
    "## Справочник ролей (from_role — ключ отсюда; роль, которой тут нет, — from_role: null)",
    rolesBlock(listRoles(db)),
    "",
    "## Агенты и их оценки",
    agentsBlock(listActiveAgents(db), agentRatings(listAllRatings(db))),
    "",
    "## Каталог моделей (бери только отсюда)",
    modelsBlock(listModels(db)),
    `Движки сервиса: ${input.engines.join(", ") || "—"}.`,
    "",
    `## Ответ`,
    `Запиши JSON-файл ${file} и больше ничего не пиши. Формат:`,
    `{"roles": [{`,
    `  "key": "латиница, цифры и дефис, с буквы, уникален",`,
    `  "title": "название роли",`,
    `  "rights": "lead | worker | reviewer",`,
    `  "phase": "need | build | curate | review",`,
    `  "instruction": "инструкция роли под эту цель",`,
    `  "from_role": "ключ из справочника или null",`,
    `  "model": {"engine": "движок", "id": "id модели из каталога"},`,
    `  "knowledge": ["kb:<id страницы базы знаний>", "путь/к/файлу/в/проекте"],`,
    `  "why": "одна строка: зачем роль"`,
    `}]}`,
  ].join("\n");
}
