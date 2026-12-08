import type { Dict } from "../index.ts";

/** Форма новой задачи и правки (pages/task-form). */
export default {
  // выбор «кто делает» (WhoDoes)
  "ИИ — исполнитель-агент": "AI — runner agent",
  Человек: "Human",
  "человек №{n}": "person #{n}",
  "Кто делает": "Handled by",
  Исполнитель: "Runner",
  "Список участников не загрузился — назначить можно позже на странице задачи":
    "Couldn’t load the members — you can assign later on the task page",
  "Загружаю участников проекта…": "Loading project members…",
  "участник проекта; задачу он закрывает сам кнопкой «Готово»": "a project member; they close the task themselves with the “Done” button",

  // списки и подсказки
  "по умолчанию": "default",
  "Не выбрано — оценит сервис": "Not set — the service will estimate",
  "не установлен": "not installed",
  "{name} (нет в сервисе)": "{name} (not in the service)",
  "Список движков не загрузился — обновите страницу": "Couldn’t load the engines — reload the page",
  "Загружаю список движков…": "Loading engines…",
  "В сервисе нет движков": "The service has no engines",
  "задача для человека — агенту её не передать": "a task for a person can’t be handed to an agent",
  "задачу уже делает исполнитель-агент": "a runner agent is already working on the task",

  // ошибки полей
  "Такой ID уже занят": "This ID is already taken",
  "Не указан спринт": "Sprint is missing",
  "Не указана область, например WEB": "Area is missing, e.g. WEB",
  "Не указано действие и объект, например ADD_LOGIN_PAGE": "Action and object are missing, e.g. ADD_LOGIN_PAGE",
  "Спринт — число, область — латинские буквы, действие и объект — латиница, цифры и «_»":
    "Sprint is a number, area is Latin letters, action and object are Latin letters, digits and “_”",
  "Укажите заголовок": "Enter a title",
  "Целое число": "A whole number",
  "Целое число минут, не меньше 1": "A whole number of minutes, at least 1",

  // тосты и ошибки
  Сохранено: "Saved",
  "Задача создана": "Task created",
  "Отправлена в работу": "Sent to work",
  "Задача создана, исполнитель запущен": "Task created, runner started",
  "{runner} возьмёт {tid}": "{runner} will take {tid}",
  "неизвестная ошибка": "unknown error",
  "не указаны файлы, которые можно менять": "no files that may be changed are listed",
  "нет ни одного пункта с текстом в «Критерии готовности»": "no item with text in the “Критерии готовности” section",
  "Чтобы запустить сразу, укажите файлы, которые можно менять": "To start right away, list the files that may be changed",

  // шапка и предупреждения
  "Исполнитель не возьмёт": "Runner won’t take it",
  "Не заполнена": "Incomplete",
  Отмена: "Cancel",
  Сохранить: "Save",
  Создать: "Create",
  "Создать и запустить": "Create and start",
  "Создать задачу не черновиком и сразу запустить на неё исполнителя": "Create the task as not a draft and start a runner on it right away",
  черновик: "draft",
  "исполнителям пока не достаётся": "runners don’t get it yet",
  "Готово к работе": "Ready to work",
  "Что не заполнено": "What’s missing",
  "Исполнитель не возьмёт задачу": "A runner won’t take this task",
  "Исполнитель возьмёт, но может понять задачу не так": "A runner will take it, but may misunderstand the task",
  "указать файлы": "list files",

  // тело задачи
  Заголовок: "Title",
  Текст: "Text",
  Просмотр: "Preview",
  "Тело (Markdown)": "Body (Markdown)",
  "Добавить вариант": "Add a variant",
  "сравнение на выбор: фото, видео, код, текст или ссылка": "a comparison to choose from: photo, video, code, text or link",

  // ID
  Спринт: "Sprint",
  Область: "Area",
  "например WEB, SERVER": "e.g. WEB, SERVER",
  "Действие и объект": "Action and object",
  "например {code}": "e.g. {code}",
  "Черновик — исполнителям пока не достаётся": "Draft — runners don’t get it yet",
  // галочки строгости (без них — задача на доверии)
  Тесты: "Tests",
  Безопасность: "Security",
  "Проверка другим агентом": "Review by another agent",
  "закрытие ждёт проверку задачи, слияние — тесты": "closing waits for the task check, merging runs tests",
  "линза security и строгий профиль песочницы": "security lens and the strict sandbox profile",
  "ставится сама при сложности «Сложная»": "set automatically for “hard” complexity",

  // свойства
  Свойства: "Properties",
  Приоритет: "Priority",
  Сложность: "Complexity",
  "нельзя менять, пока задача в работе": "can’t be changed while the task is in progress",
  "предложено автоматически": "suggested automatically",
  "Подсказка:": "Hint:",
  Взять: "Take",
  "Оценка, минут": "Estimate, minutes",
  "сколько минут работы исполнителя": "how many minutes of runner work",
  Движок: "Engine",
  Модель: "Model",
  "Потолок ходов": "Turn limit",
  "Сколько шагов может сделать исполнитель. Пусто — 80": "How many steps the runner may take. Empty — 80",

  // зависимости
  Зависимости: "Dependencies",
  "Ждёт задач": "Waiting on tasks",
  "Предупреждение: неизвестные задачи — {ids}": "Warning: unknown tasks — {ids}",
  "Задачи, которые должны быть готовы раньше. По одной в строке": "Tasks that must be done first. One per line",
  "Добавить зависимость": "Add a dependency",
  "начните вводить ID задачи проекта": "start typing a project task ID",

  // файлы и закрытие
  Файлы: "Files",
  "Какие файлы можно менять": "Files allowed to change",
  "Папки и файлы, которые исполнитель может менять. По одному пути в строке": "Folders and files the runner may change. One path per line",
  Закрытие: "Closing",
  Проверка: "Check",
  "Команда, которая должна пройти перед закрытием": "A command that must pass before closing",
  "пусто — команда проекта": "empty — the project’s command",

  // подтверждение
  "Задача заполнена не полностью": "The task isn’t fully filled in",
  "Всё равно перевести в работу?": "Move it to work anyway?",
  "Всё равно готово": "Ready anyway",
} satisfies Dict;
