/**
 * Помощник внизу страниц проекта: где владелец сейчас и что ему предложить.
 * Здесь только чистые функции — по адресу и готовности проекта; сам помощник — `AssistantBar.tsx`.
 */
import type { ReadinessKey } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Страница, на которой открыт помощник. */
export type AssistantPage = "overview" | "board" | "task" | "docs" | "settings" | "agents" | "other";

/**
 * Какая страница проекта `pid` открыта. `null` — помощника здесь нет: чат проекта (там и так чат),
 * новый проект и всё вне проекта.
 */
export function pageOf(pathname: string, pid: number): AssistantPage | null {
  const base = `/p/${pid}`;
  const under = (to: string) => pathname === to || pathname.startsWith(`${to}/`);
  if (under(`/projects/${pid}/edit`)) return "settings";
  if (!under(base)) return null;
  const rest = pathname.slice(base.length).replace(/\/$/, "");
  if (rest === "") return "board";
  if (/^\/c(?:\/|$)/.test(rest)) return null;
  if (rest === "/overview") return "overview";
  if (rest === "/agents") return "agents";
  if (/^\/tasks\/(?:new|quick)$/.test(rest)) return "board";
  if (/^\/tasks\/[^/]+/.test(rest)) return "task";
  if (/^\/(?:docs|kb)(?:\/|$)/.test(rest)) return "docs";
  return "other";
}

/** Название страницы для владельца и для модели. */
export function pageTitle(page: AssistantPage): string {
  switch (page) {
    case "overview":
      return t("О проекте");
    case "board":
      return t("Доска");
    case "task":
      return t("Задача");
    case "docs":
      return t("Документы");
    case "settings":
      return t("Настройки проекта");
    case "agents":
      return t("Исполнители");
    case "other":
      return t("Проект");
  }
}

/**
 * Подсказка помощника. `prompt` — что уйдёт модели; `fill` — не отправлять сразу, а положить в поле:
 * владелец допишет своё (например, вставит свои тексты).
 */
export interface Suggestion {
  label: string;
  prompt: string;
  fill?: boolean;
}

/** Невыполненные пункты готовности проекта → подсказки (помощник может помочь не со всеми). */
const FIX: Partial<Record<ReadinessKey, Suggestion>> = {
  description: {
    label: t("Написать описание проекта"),
    prompt: t("Прочитай код проекта и напиши описание для настроек: что это за проект и для кого, 3–5 предложений. Дай готовый текст для поля «Описание»."),
  },
  goal: {
    label: t("Сформулировать цель"),
    prompt: t("Посмотри проект и задачи на доске и предложи текущую цель проекта одной-двумя фразами. Дай готовый текст для поля «Текущая цель»."),
  },
  check: {
    label: t("Подобрать команду проверки"),
    prompt: t("Найди в проекте, как запускаются проверка типов, линтер и тесты, и предложи команду проверки для поля «Проверка». Объясни, что она проверяет."),
  },
  rules: {
    label: t("Написать правила для агентов"),
    prompt: t("Прочитай код проекта и предложи правила для агентов: стиль кода, запреты, что не трогать, как проверять. Дай готовый текст для поля «Правила» — короткий нумерованный список."),
  },
  kb: {
    label: t("Заполнить базу знаний"),
    prompt: t("Предложи 3–5 страниц базы знаний для этого проекта: как устроен код, как принято работать, что важно знать агенту. Для каждой — название и короткий план."),
  },
};

/** До трёх подсказок для страницы; на «Настройках» — по невыполненным пунктам готовности проекта. */
export function suggestionsFor(page: AssistantPage, open: readonly ReadinessKey[] = []): Suggestion[] {
  const fixes = open.flatMap((k) => (FIX[k] ? [FIX[k]] : []));
  switch (page) {
    case "settings":
      return (fixes.length > 0
        ? fixes
        : [
            {
              label: t("Проверить настройки"),
              prompt: t("Посмотри настройки проекта (описание, цель, проверку, правила) и код. Что устарело или стоит поправить? Предложи готовые тексты."),
            },
          ]
      ).slice(0, 3);
    case "docs":
      return [
        {
          label: t("Собрать документ из моих текстов"),
          prompt: t("Собери из этих текстов страницу документа: заголовок, разделы, без повторов. Мои тексты:\n\n"),
          fill: true,
        },
        {
          label: t("Описать, как устроен проект"),
          prompt: t("Прочитай код и напиши страницу «Как устроен проект»: части, где что лежит, как они связаны, как запустить и проверить."),
        },
        ...(open.includes("kb") ? [FIX.kb!] : []),
      ].slice(0, 3);
    case "board":
      return [
        {
          label: t("Разложить цель на задачи"),
          prompt: t("Возьми текущую цель проекта и задачи на доске. Чего не хватает до цели? Предложи следующие задачи списком: заголовок и одна фраза, что сделать."),
        },
        {
          label: t("Почему стоит работа?"),
          prompt: t("Посмотри доску: что сейчас в работе, на паузе, ждёт ответа или застряло? Коротко — что мешает и что сделать мне."),
        },
      ];
    case "overview":
      return [
        {
          label: t("Что мешает продвижению?"),
          prompt: t("Посмотри цель проекта, доску и последние влитые задачи. Как идёт продвижение к цели и что мешает? Три самых важных шага."),
        },
        {
          label: t("Итоги недели"),
          prompt: t("Что сделано в проекте за последние 7 дней: что влито, что застряло, сколько потрачено. Коротко, списком."),
        },
      ];
    case "task":
      return [
        {
          label: t("Что с этой задачей?"),
          prompt: t("Объясни простыми словами, что происходит с этой задачей: что уже сделано, на чём остановилась, что нужно от меня."),
        },
        {
          label: t("Разобраться, почему пауза"),
          prompt: t("Если задача на паузе или упала — найди причину в её заметках и журнале и предложи, как продолжить."),
        },
      ];
    case "agents":
      return [
        {
          label: t("Почему никто не работает?"),
          prompt: t("Посмотри исполнителей и очередь задач проекта. Почему сейчас никто не работает или работают не над тем? Что сделать мне?"),
        },
      ];
    case "other":
      return [];
  }
}

/** Названия невыполненных пунктов готовности — модели в контекст. */
const OPEN_LABEL: Record<ReadinessKey, string> = {
  description: "описание",
  goal: "цель",
  check: "команда проверки",
  rules: "правила для агентов",
  kb: "база знаний",
  agents: "агенты",
};

/**
 * Сообщение модели: сначала где владелец (страница, адрес, что не заполнено), потом его слова.
 * Строка про место — в начале, чтобы модель отвечала про эту страницу; владелец видит её в ленте как есть.
 */
export function assistantMessage(input: {
  page: AssistantPage;
  pathname: string;
  open: readonly ReadinessKey[];
  text: string;
}): string {
  const where = `[Помощник: страница «${pageTitle(input.page)}», ${input.pathname}`;
  const open = input.open.length > 0 ? `; в проекте не заполнено: ${input.open.map((k) => OPEN_LABEL[k]).join(", ")}` : "";
  const hint =
    input.page === "settings"
      ? ". Покажи предлагаемый текст и сразу вызови update_project с ним (только меняемые поля): владелец применит его кнопкой «Разрешить». Файлы не правь."
      : input.page === "docs"
        ? ". Готовую страницу предлагай сразу инструментом create_kb_page: владелец создаст её кнопкой «Разрешить»."
        : ".";
  return `${where}${open}${hint}]\n\n${input.text.trim()}`;
}
