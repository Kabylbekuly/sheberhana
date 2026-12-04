import type { Dict } from "../index.ts";

/** Компоненты чата: components/chat/** (лента, поле ввода, роли, ход модели, карточки). */
export default {
  // labels.ts
  Вы: "You",
  Система: "System",
  "(в архиве)": "(archived)",

  // ChatComposer
  "Чат в архиве": "Chat is archived",
  "Напишите сообщение… (Enter — отправить, Shift+Enter — новая строка)": "Write a message… (Enter to send, Shift+Enter for a new line)",
  Сообщение: "Message",
  "Роли чата": "Chat roles",
  "Основная модель": "Main model",
  "Выберите модель": "Choose a model",
  "Нет активных агентов": "No active agents",
  Остановить: "Stop",
  Отправить: "Send",

  // ChatFeed
  "Карточка, которую сайт не умеет показать": "A card this site can't display",
  "Выделить сообщение: {name}, {when}": "Select message: {name}, {when}",
  критика: "critique",
  "Сообщений пока нет": "No messages yet",
  "Напишите сообщение ниже, чтобы начать разговор.": "Write a message below to start the conversation.",
  "Загрузка сообщений…": "Loading messages…",
  "Не удалось загрузить сообщения": "Couldn't load messages",
  Раньше: "Earlier",
  "Сообщения чата": "Chat messages",

  // ChatRoles
  "Добавьте роль, чтобы позвать критику": "Add a role to ask for a critique",
  "Роли уже отвечают": "Roles are already answering",
  "Все роли чата ответят на разговор": "All chat roles will respond to the conversation",
  "Роли:": "Roles:",
  "загрузка…": "loading…",
  "Роли не загрузились": "Couldn't load roles",
  Повторить: "Retry",
  "пишет…": "writing…",
  "Роль {label}, пишет": "Role {label}, writing",
  "Роль {label}": "Role {label}",
  "Модель роли «{name}»": "Model for role “{name}”",
  "Как в настройках": "As in settings",
  "Моделей Claude в каталоге нет": "No Claude models in the catalog",
  "Убрать из чата": "Remove from chat",
  "Не больше {n} ролей": "No more than {n} roles",
  "Добавить роль в чат": "Add a role to the chat",
  Роль: "Role",
  "Загрузка ролей…": "Loading roles…",
  "Справочник ролей не загрузился": "Couldn't load the role catalog",
  "В справочнике нет ролей": "No roles in the catalog",
  "Все роли уже в чате": "All roles are already in the chat",
  "не больше {n} ролей": "no more than {n} roles",
  "Критика ролей": "Role critique",

  // TurnProgress
  "думает…": "thinking…",
  "в очереди: {n}": "queued: {n}",

  // cards/ChatCard
  "Загрузка карточки…": "Loading card…",
  "Не удалось загрузить карточку": "Couldn't load the card",
  "Задача из чата недоступна": "The task from the chat is unavailable",
  "План из чата недоступен": "The plan from the chat is unavailable",

  // cards/ConfirmCard
  "ждёт решения": "awaiting decision",
  разрешено: "allowed",
  отклонено: "rejected",
  "не вышло": "failed",
  "Запустить задачу {id}": "Start task {id}",
  "В очередь: {ids}": "To the queue: {ids}",
  "вариант {n}": "option {n}",
  "Ответить на вопрос {id}": "Answer question {id}",
  "Модель просит разрешения": "The model asks for permission",
  "Подтверждение действий": "Action confirmation",
  "Действий нет.": "No actions.",
  Разрешить: "Allow",
  Отклонить: "Reject",
  "Не удалось передать решение": "Couldn't send the decision",

  // cards/PlanCard
  "План из чата": "Plan from chat",
  "План {id}": "Plan {id}",
  "идёт планирование": "planning in progress",
  "ждёт утверждения": "awaiting approval",
  утверждён: "approved",
  отклонён: "rejected",
  "не удалось": "failed",
  остановлен: "stopped",
  Утвердить: "Approve",
  "Задачи плана уйдут в очередь исполнителей.": "The plan's tasks will go to the runners' queue.",
  "Не удалось утвердить план": "Couldn't approve the plan",

  // cards/QuestionCard
  "Вопрос исполнителя": "Runner's question",
  "Вариантов нет — ответьте в задаче.": "No options — answer in the task.",
  Отвечено: "Answered",
  "Вопрос недоступен — откройте задачу.": "The question is unavailable — open the task.",
  "Не удалось ответить": "Couldn't answer",

  // cards/TaskCard
  "Модель пишет черновик…": "The model is writing a draft…",
  Готово: "Done",
  "В очереди планирования…": "In the planning queue…",
  "Идёт планирование…": "Planning in progress…",
  "Не вышло": "Failed",
  "План удалён": "Plan deleted",
  "Задача удалена": "Task deleted",
  "Задача из чата": "Task from chat",
  Создать: "Create",
  "Черновик: «Создать» отправит задачу в очередь исполнителей.": "Draft: “Create” will send the task to the runners' queue.",
  "Не удалось создать задачу": "Couldn't create the task",
} satisfies Dict;
