import type { Dict } from "../index.ts";

// Помощник внизу страниц проекта (components/assistant).
export default {
  Помощник: "Assistant",
  "Помощник: {page}": "Assistant: {page}",
  "Изменить настройки проекта": "Change project settings",
  "(пусто)": "(empty)",
  "Быстрая проверка": "Quick check",
  "Настройки проекта": "Project settings",
  Задача: "Task",
  Проект: "Project",
  "Открыть чат": "Open chat",
  "Новый разговор": "New conversation",
  "Свернуть помощника": "Collapse assistant",
  "Показать разговор": "Show conversation",
  "Вопрос помощнику": "Question for the assistant",
  "Спросить помощника про «{page}»…": "Ask the assistant about “{page}”…",
  "Отправить помощнику": "Send to the assistant",
  "Помощник не получил вопрос": "The assistant didn't get the question",
  "Спросите помощника — ответит основная модель проекта.": "Ask the assistant — the project's main model will answer.",
  "Написать описание проекта": "Write the project description",
  "Сформулировать цель": "Phrase the goal",
  "Подобрать команду проверки": "Find the check command",
  "Написать правила для агентов": "Write rules for agents",
  "Заполнить базу знаний": "Fill in the knowledge base",
  "Проверить настройки": "Review the settings",
  "Собрать документ из моих текстов": "Build a document from my notes",
  "Описать, как устроен проект": "Describe how the project works",
  "Разложить цель на задачи": "Break the goal into tasks",
  "Почему стоит работа?": "Why has work stopped?",
  "Что мешает продвижению?": "What's blocking progress?",
  "Итоги недели": "Week in review",
  "Что с этой задачей?": "What's going on with this task?",
  "Разобраться, почему пауза": "Find out why it's on hold",
  "Почему никто не работает?": "Why is nobody working?",
  "Прочитай код проекта и напиши описание для настроек: что это за проект и для кого, 3–5 предложений. Дай готовый текст для поля «Описание».":
    "Read the project's code and write a description for the settings: what the project is and who it's for, in 3–5 sentences. Give ready-to-paste text for the “Description” field.",
  "Посмотри проект и задачи на доске и предложи текущую цель проекта одной-двумя фразами. Дай готовый текст для поля «Текущая цель».":
    "Look at the project and the board, and suggest the project's current goal in one or two sentences. Give ready-to-paste text for the “Current goal” field.",
  "Найди в проекте, как запускаются проверка типов, линтер и тесты, и предложи команду проверки для поля «Проверка». Объясни, что она проверяет.":
    "Find how the project runs type checks, the linter and tests, and suggest a command for the “Check” field. Explain what it checks.",
  "Прочитай код проекта и предложи правила для агентов: стиль кода, запреты, что не трогать, как проверять. Дай готовый текст для поля «Правила» — короткий нумерованный список.":
    "Read the project's code and suggest rules for agents: code style, things not to do, what not to touch, how to check work. Give ready-to-paste text for the “Rules” field as a short numbered list.",
  "Предложи 3–5 страниц базы знаний для этого проекта: как устроен код, как принято работать, что важно знать агенту. Для каждой — название и короткий план.":
    "Suggest 3–5 knowledge base pages for this project: how the code is organized, how work is done here, what an agent must know. For each, a title and a short outline.",
  "Посмотри настройки проекта (описание, цель, проверку, правила) и код. Что устарело или стоит поправить? Предложи готовые тексты.":
    "Review the project settings (description, goal, check, rules) against the code. What is outdated or worth fixing? Suggest ready-to-paste text.",
  "Собери из этих текстов страницу документа: заголовок, разделы, без повторов. Мои тексты:\n\n":
    "Turn these notes into a document page: a title, sections, no repetition. My notes:\n\n",
  "Прочитай код и напиши страницу «Как устроен проект»: части, где что лежит, как они связаны, как запустить и проверить.":
    "Read the code and write a “How the project works” page: its parts, where things live, how they connect, how to run and check it.",
  "Возьми текущую цель проекта и задачи на доске. Чего не хватает до цели? Предложи следующие задачи списком: заголовок и одна фраза, что сделать.":
    "Take the project's current goal and the tasks on the board. What's missing to reach it? Suggest the next tasks as a list: a title and one sentence on what to do.",
  "Посмотри доску: что сейчас в работе, на паузе, ждёт ответа или застряло? Коротко — что мешает и что сделать мне.":
    "Look at the board: what's in progress, on hold, waiting for an answer or stuck? Briefly: what's blocking and what should I do.",
  "Посмотри цель проекта, доску и последние влитые задачи. Как идёт продвижение к цели и что мешает? Три самых важных шага.":
    "Look at the project goal, the board and recently merged tasks. How is progress toward the goal, and what's in the way? The three most important next steps.",
  "Что сделано в проекте за последние 7 дней: что влито, что застряло, сколько потрачено. Коротко, списком.":
    "What happened in the project over the last 7 days: what was merged, what got stuck, how much was spent. Briefly, as a list.",
  "Объясни простыми словами, что происходит с этой задачей: что уже сделано, на чём остановилась, что нужно от меня.":
    "Explain in plain words what's happening with this task: what's done, where it stopped, what's needed from me.",
  "Если задача на паузе или упала — найди причину в её заметках и журнале и предложи, как продолжить.":
    "If the task is on hold or failed, find the cause in its notes and log, and suggest how to continue.",
  "Посмотри исполнителей и очередь задач проекта. Почему сейчас никто не работает или работают не над тем? Что сделать мне?":
    "Look at the project's runners and task queue. Why is nobody working right now, or working on the wrong thing? What should I do?",
} satisfies Dict;
