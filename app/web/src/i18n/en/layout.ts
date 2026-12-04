import type { Dict } from "../index.ts";

/**
 * Каркас сайта: layout/** — меню, шапка, палитра команд, уведомления, путь шапки.
 * Строки, которые уже переведены в других файлах («Доска», «Проект», «Новая задача», «Тема: {name}»…), здесь не повторяются.
 */
export default {
  // меню (Layout.tsx)
  "Поиск и команды": "Search and commands",
  Поиск: "Search",
  "Развернуть меню": "Expand menu",
  "Свернуть меню": "Collapse menu",
  Меню: "Menu",
  Разделы: "Sections",
  "Расход и настройки": "Spending and settings",

  // состояние сервиса внизу меню
  "сервис работает": "service is running",
  "сервис работает · события: нет связи": "service is running · events: offline",
  "сервис недоступен: {error}": "service unavailable: {error}",
  "сервис недоступен: {error} · события: нет связи": "service unavailable: {error} · events: offline",
  "v{version} · схема БД {schema} · события: онлайн": "v{version} · DB schema {schema} · events: online",
  "v{version} · схема БД {schema} · события: нет связи": "v{version} · DB schema {schema} · events: offline",
  "подключаюсь…": "connecting…",

  // палитра команд (CommandPalette.tsx)
  "Раздел, проект, задача или действие": "Section, project, task or action",
  "Раздел, проект, задача или команда…": "Section, project, task or command…",
  "Ничего не найдено.": "Nothing found.",
  Задача: "Task",
  "Открыть задачу {id}": "Open task {id}",
  Перейти: "Go to",
  Проекты: "Projects",
  Задачи: "Tasks",
  Действия: "Actions",
  "Новая задача — подробно": "New task — detailed",
  "Новая страница базы знаний": "New knowledge base page",
  "Подключить проект": "Connect a project",

  // переключатели в пути шапки (CrumbSwitcher.tsx)
  "Загружаю…": "Loading…",
  "Не удалось загрузить": "Failed to load",
  "Ничего не нашлось": "Nothing found",
  "Переключить: {label}": "Switch: {label}",
  "Найти проект…": "Find a project…",
  "Найти задачу…": "Find a task…",
  "Найти чат…": "Find a chat…",
  "Найти оркестр…": "Find an orchestra…",
  "Найти план…": "Find a plan…",
  "Найти страницу…": "Find a page…",
  "Найти агента…": "Find an agent…",
  "Чат №{id}": "Chat #{id}",
  "Оркестр №{id}": "Orchestra #{id}",
  "План №{id}": "Plan #{id}",

  // правая часть шапки (HeaderStatus.tsx)
  "Недельный лимит {engine}: использовано {used}": "Weekly limit of {engine}: {used} used",
  "Недельный лимит {engine}: использовано {used}, сброс {when}": "Weekly limit of {engine}: {used} used, resets {when}",
  лимит: "limit",
  "Живой статус: нет данных": "Live status: no data",
  "Не удалось загрузить: {error}": "Couldn't load: {error}",
  "нет данных": "no data",
  "работает|работают|работают": "running",
  "все проекты": "all projects",
  "проект {pid}": "project {pid}",
  "Живой статус, {where}: {work}": "Live status, {where}: {work}",
  "{where}: {work}, расход сегодня {cost}": "{where}: {work}, spending today {cost}",
  "Ждёт меня: {n}": "Waiting for me: {n}",

  // уведомления (NotificationsBell.tsx)
  Уведомления: "Notifications",
  "Уведомления: {n} непрочитанных": "Notifications: {n} unread",
  "Прочитать все": "Mark all as read",
  "Уведомлений пока нет": "No notifications yet",
  "Последние уведомления": "Recent notifications",
  "Все уведомления": "All notifications",
  Настройки: "Settings",

  // человек со своим входом (PersonChrome.tsx)
  "Выберите проект": "Pick a project",
  "проект не выбран": "no project selected",
  "вы не участник": "you are not a member",
  "Ваши проекты": "Your projects",
  "вас пока не добавили в проекты": "you haven't been added to any project yet",
  "Не удалось выйти": "Couldn't sign out",
  "Вы вошли: {name}": "Signed in: {name}",
  "Вы вошли: {name}, {role}": "Signed in: {name}, {role}",
  "вход по ссылке из Telegram": "signed in by a link from Telegram",
  Выйти: "Sign out",

  // путь и заголовки шапки (path.ts)
  "Нет такой страницы": "No such page",
  Панель: "Dashboard",
  Роли: "Roles",
  Модели: "Models",
  "Модель по сложности": "Model by complexity",
  "Лимиты движков": "Engine limits",
  Рейтинг: "Rating",
  Движки: "Engines",
  Расход: "Spending",
  "Резервная копия": "Backup",
  Идеи: "Ideas",
  Идея: "Idea",
  История: "History",
  Исполнители: "Runners",
  Правка: "Edit",
  День: "Day",
  Итог: "Summary",
  "База знаний": "Knowledge base",
  Корзина: "Trash",
  "Вопросы владельцу": "Questions for the owner",
  "Граф проекта": "Project graph",
  "Новая страница": "New page",
  "Страница {id}": "Page {id}",
  Сегодня: "Today",
  Агенты: "Agents",
  Агент: "Agent",
  "Новый агент": "New agent",
} satisfies Dict;
