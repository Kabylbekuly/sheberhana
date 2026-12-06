import type { Dict } from "../index.ts";

/** Главная: страница «Ждёт меня», карточки проектов, блоки «Сегодня» (строка дня, кто что делает, 14 дней), личный список. */
export default {
  // страница «Ждёт меня» (DashboardPage.tsx, route.tsx)
  "Ждёт меня": "Waiting for me",
  "Не удалось узнать, кто работает": "Could not find out who is working",
  "Загружаю, кто работает…": "Loading who is working…",
  "Сейчас никто не работает": "Nobody is working right now",
  "Сейчас работают: {list}": "Working now: {list}",
  "загружаю панель…": "loading dashboard…",
  "Не удалось загрузить панель": "Could not load the dashboard",
  "Подключите первый проект": "Connect your first project",
  "Подключите папку с git-репозиторием — здесь появятся проекты, агенты и решения.":
    "Connect a folder with a git repository — projects, agents and decisions will appear here.",
  "Подключить проект": "Connect a project",

  // первый запуск на пустой главной (FirstRun.tsx)
  "Попробовать на демо-проекте": "Try it on a demo project",
  "Sheberhana создаст маленький учебный репозиторий в домашней папке (sheberhana-demo) и одну лёгкую задачу. Агент возьмёт её сразу: за несколько минут вы увидите путь «задача → агент → проверка → влито», не рискуя своим проектом.":
    "Sheberhana will create a tiny practice repository in your home folder (sheberhana-demo) with one easy task. An agent takes it right away: in a few minutes you see the whole path “task → agent → check → merged” without risking your own project.",
  "Демо-проект готов: агент взял пробную задачу": "The demo project is ready: an agent took the practice task",
  "Демо-проект готов, но агент не запущен: {why}": "The demo project is ready, but the agent did not start: {why}",
  "Не удалось создать демо-проект": "Could not create the demo project",
  "Чем будут работать агенты": "What the agents will run on",
  "Движки": "Engines",
  "Проверяю движки…": "Checking engines…",
  "Не удалось узнать, какие движки установлены": "Could not find out which engines are installed",
  "установлен": "installed",
  "не установлен": "not installed",
  "Claude Code не найден: агенты возьмут другие движки. Чтобы работал и Claude, поставьте его и войдите.":
    "Claude Code is not installed: the agents will use the other engines. To use Claude too, install it and sign in.",
  "Агентам нечем работать: поставьте Claude Code (npm i -g @anthropic-ai/claude-code), запустите claude и войдите, затем обновите страницу.":
    "The agents have nothing to run on: install Claude Code (npm i -g @anthropic-ai/claude-code), run claude and sign in, then reload this page.",
  "Проверить вход в Claude": "Check the Claude sign-in",
  "Не удалось проверить вход": "Could not check the sign-in",
  "Claude отвечает — можно начинать": "Claude answers — you can start",
  "Claude не ответил: {why}": "Claude did not answer: {why}",
  "Всё решено": "All decided",
  "Общая доска": "All-projects board",

  // состояние проекта (labels.tsx)
  "работает": "working",
  "ждёт меня": "waiting for me",
  "отдыхает": "idle",
  "ошибка": "error",

  // карточки проектов (overview/)
  "в {branch}": "into {branch}",
  "в работу": "to work",
  "черновики": "drafts",
  "новые": "new",
  "в работе": "in progress",
  "на проверке": "in review",
  "пауза": "on hold",
  "готово": "done",
  "папка не найдена": "folder not found",
  "ждёт вас: {n}": "waiting for you: {n}",
  "расход сегодня {cost}": "spent today {cost}",
  "событий пока нет": "no events yet",
  "Доска": "Board",
  "День": "Day",
  "Запуск": "Runners",
  "загрузка…": "loading…",
  "Проекты": "Projects",

  // личный список человека со своим входом (my/)
  "сигнал": "signal",
  "ждут вашего ответа": "awaiting your reply",
  "перепроверка": "retest",
  "ваша задача": "your task",
  "вывод темы": "topic conclusion",
  "срок темы": "topic deadline",
  "зовут дежурного": "on-call needed",
  "упоминание": "mention",
  "· просрочено": "· overdue",
  "Не удалось загрузить «Ждёт меня»": "Could not load Waiting for me",
  "загружаю, что ждёт вас…": "loading what is waiting for you…",
  "Ничего не ждёт": "Nothing is waiting",
  "Когда вас позовут в теме, назначат задачу или перепроверку — она появится здесь.":
    "When you are called into a topic or assigned a task or a retest, it will appear here.",
  "Напоминания": "Reminders",
  "Напоминания · новых {n}": "Reminders · {n} new",
  "Отметить прочитанными": "Mark as read",

  // строка дня (home/)
  "влито": "merged",
  "взято": "taken",
  "создано": "created",
  "на паузе": "on hold",
  "так же": "same",
  "{m} мин": "{m} min",
  "{h} ч {m} мин": "{h} h {m} min",
  "Не удалось загрузить главную": "Could not load the home blocks",
  "Не удалось загрузить строку дня": "Could not load the day line",
  "Сегодня": "Today",
  "сегодня:": "today:",
  " больше на ": " up by ",
  " меньше на ": " down by ",
  "весь вчерашний день: {counts}": "all of yesterday: {counts}",
  "вчера к этому часу: {counts}": "yesterday by this hour: {counts}",

  // кто что делает (home/)
  "{who} остановлен": "{who} stopped",
  "Остановлено: {n}": "Stopped: {n}",
  "Кто что делает": "Who is doing what",
  "Остановить всё": "Stop all",
  "Никто не работает": "Nobody is working",
  "Запустить": "Start",
  "Почему стоит": "Why it is stalled",
  "{project} стоит: {reason}": "{project} is stalled: {reason}",
  "ждёт задачу": "waiting for a task",
  "Остановить {who}": "Stop {who}",
  "Вся лента": "Full feed",
  "Остановить всё?": "Stop all?",
  "Остановить всех исполнителей ({n}) во всех проектах?": "Stop all runners ({n}) in all projects?",

  // за 14 дней, оценки, расход (home/)
  "За 14 дней": "Last 14 days",
  "Влито по дням": "Merged per day",
  "{day}: влито {n}": "{day}: {n} merged",
  "За 14 дней ничего не влито": "Nothing merged in 14 days",
  "Возвраты по дням": "Returns per day",
  "Возвраты по дням за 14 дней": "Returns per day over 14 days",
  "влито: {merged} · возвратов: {returned} · среднее время до слияния: {avg}":
    "merged: {merged} · returns: {returned} · average time to merge: {avg}",
  "Оценки агентов": "Agent ratings",
  "Весь рейтинг": "Full rating",
  "Оценок пока нет — поставьте звёзды влитой задаче, и здесь появятся агенты":
    "No ratings yet — rate a merged task with stars and agents will appear here",
  "{n}% с первого раза": "{n}% first time",
  "Расход и токены": "Spending and tokens",
  "{n} токенов": "{n} tokens",
  "Подробнее о расходе": "Spending details",
} satisfies Dict;
