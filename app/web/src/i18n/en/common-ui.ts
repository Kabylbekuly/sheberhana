import type { Dict } from "../index.ts";

/**
 * Общие части сайта: компоненты (`components/app`, `charts`, `project-tree`, `ui`), вход, PWA и телефон,
 * вложения и Markdown. Термины — как в docs/TRANSLATING.md.
 */
export default {
  // общие слова и состояния (components/app, components/ui)
  Отмена: "Cancel",
  Закрыть: "Close",
  Ещё: "More",
  Повторить: "Retry",
  // выпадающий список (components/ui/select)
  "Выберите…": "Choose…",
  "Поиск в списке": "Search the list",
  "Поиск…": "Search…",
  Варианты: "Options",
  "Ничего не найдено": "Nothing found",
  Загрузка: "Loading",
  "загрузка…": "loading…",
  "Не удалось загрузить": "Couldn't load",
  "неизвестная ошибка": "unknown error",
  "Заполните поле": "Fill in this field",
  "обязательное поле": "required field",
  Меню: "Menu",
  "Навигация по сайту.": "Site navigation.",
  "Свернуть или развернуть меню": "Collapse or expand the menu",
  Команды: "Commands",
  "Найдите команду или страницу": "Find a command or a page",

  // шапка страницы и вкладки проекта
  "Назад: {label}": "Back: {label}",
  Путь: "Path",
  Действия: "Actions",
  "Вкладки проекта": "Project tabs",
  Обзор: "Overview",
  "База знаний": "Knowledge base",
  Планы: "Plans",
  Оркестр: "Orchestra",
  Доска: "Board",
  История: "History",
  Исполнители: "Runners",
  работают: "running",

  // карточки задач
  "предложено автоматически": "suggested automatically",
  авто: "auto",
  "Исполнитель не возьмёт: {reason}": "The runner will not take it: {reason}",
  "Карточка не заполнена: {reason} — исполнитель возьмёт, но может понять задачу не так":
    "The card is incomplete: {reason} — a runner will take it but may misread the task",
  "Не заполнена": "Incomplete",
  Лёгкая: "Easy",
  Обычная: "Normal",
  Сложная: "Hard",
  лёгкая: "easy",
  обычная: "normal",
  сложная: "hard",

  // графики
  "Нет данных": "No data",
  "Столбцы по дням": "Bars by day",
  "лимит превышен": "limit exceeded",
  "близко к лимиту": "close to the limit",
  "{value} из {max}": "{value} of {max}",
  Расход: "Spending",

  // дерево проектов
  "чаты загружаются…": "loading chats…",
  "чаты не загрузились": "chats failed to load",
  "Ещё {n}": "{n} more",
  "Новый чат": "New chat",
  "не удалось создать чат": "failed to create the chat",
  "проекты загружаются…": "loading projects…",
  "проекты не загрузились": "projects failed to load",
  "проектов нет": "no projects",
  "Свернуть проект {name}": "Collapse project {name}",
  "Развернуть проект {name}": "Expand project {name}",
  Документы: "Documents",
  "Подключить новый проект": "Connect a new project",

  // вход
  Вход: "Sign in",
  "Вы владелец?": "Are you the owner?",
  "Вы за компьютером, где работает sheberhana? Выполните в терминале {command} — сайт откроется уже со входом.":
    "Are you at the computer where sheberhana runs? Run {command} in a terminal — the site will open already signed in.",
  "Войдите: напишите боту /login": "Sign in: message the bot /login",
  "Напишите боту sheberhana в Telegram команду /login — он пришлёт ссылку для входа. Ссылка действует 10 минут.":
    "Send the sheberhana bot the /login command in Telegram — it will reply with a sign-in link. The link works for 10 minutes.",
  "Раздел только для владельца": "Owner-only section",
  "Этот раздел только для владельца": "This section is for the owner only",
  "Вам открыты «Ждёт меня», доска, чат и база знаний ваших проектов.":
    "You can open “Waiting for me”, the board, chat and the knowledge base of your projects.",
  "К «Ждёт меня»": "Go to “Waiting for me”",
  "Ссылка устарела или уже использована — напишите боту /login, он пришлёт новую.":
    "The link has expired or was already used — message the bot /login and it will send a new one.",
  "вхожу по ссылке…": "signing in by link…",
  "Не удалось войти": "Could not sign in",
  "На главную": "Home",

  // телефон и push
  "Устройство без подписи": "Unnamed device",
  "Буфер обмена недоступен — скопируйте адрес вручную": "Clipboard is unavailable — copy the address manually",
  Скопировано: "Copied",
  "Не удалось скопировать — выделите адрес и скопируйте вручную": "Could not copy — select the address and copy it manually",
  "QR-код для входа с телефона": "QR code for signing in from a phone",
  "Наведите камеру телефона на QR-код или откройте ссылку в браузере телефона.":
    "Point your phone camera at the QR code or open the link in the phone's browser.",
  "Скопировать ссылку": "Copy link",
  "Код одноразовый, действует до {time}.": "The code is single-use and valid until {time}.",
  "Адрес для телефона не определён": "The phone address is not defined",
  "Одноразовый код: {code} (действует до {time}).": "Single-use code: {code} (valid until {time}).",
  "вход {ago}": "signed in {ago}",
  "был {ago}": "seen {ago}",
  "Отозвано входов: {n}": "Sign-ins revoked: {n}",
  "Активных входов не было": "There were no active sign-ins",
  "Push на этом устройстве включён": "Push is on for this device",
  "Push на этом устройстве отключён": "Push is off for this device",
  "Этот браузер не поддерживает web push. На iPhone сначала добавьте сайт на экран «Домой».":
    "This browser does not support web push. On iPhone, first add the site to the Home Screen.",
  "Уведомления запрещены в настройках браузера — разрешите их там, чтобы включить push.":
    "Notifications are blocked in the browser settings — allow them there to turn push on.",
  "Проверяем состояние подписки…": "Checking the subscription…",
  "Обновляем подписку…": "Updating the subscription…",
  "Приходят на это устройство, даже когда сайт закрыт (по правилам столбцов «Браузер» и «Telegram»).":
    "Delivered to this device even when the site is closed (by the rules of the “Browser” and “Telegram” columns).",
  Телефон: "Phone",
  "входов: {n}": "sign-ins: {n}",
  "Откройте SHEBERHANA на телефоне по одноразовому QR-коду через Tailscale: можно отвечать на вопросы агентов, вливать задачи и получать push-уведомления.":
    "Open SHEBERHANA on your phone with a single-use QR code over Tailscale: answer agents' questions, merge tasks and get push notifications.",
  "Обновить QR для входа": "Refresh sign-in QR",
  "Показать QR для входа": "Show sign-in QR",
  Скрыть: "Hide",
  "Push на этом устройстве": "Push on this device",
  "Входы с телефона": "Phone sign-ins",
  "Отозвать все": "Revoke all",
  "загружаю входы…": "loading sign-ins…",
  "Активных входов с телефона нет.": "There are no active phone sign-ins.",
  "Отозвать все входы с телефона?": "Revoke all phone sign-ins?",
  "Все телефоны будут разлогинены, а выданные неиспользованные коды входа перестанут действовать. Войти снова можно по новому QR-коду.":
    "All phones will be signed out and unused sign-in codes will stop working. You can sign in again with a new QR code.",
  "Браузер вернул неполную подписку push (нет endpoint или ключей)":
    "The browser returned an incomplete push subscription (no endpoint or keys)",
  "Этот браузер не поддерживает web push": "This browser does not support web push",
  "Уведомления запрещены в настройках браузера": "Notifications are blocked in the browser settings",
  "Разрешение на уведомления не выдано": "Notification permission was not granted",
  "PushManager недоступен в этом браузере": "PushManager is unavailable in this browser",

  // вложения и варианты
  "{n} КБ": "{n} KB",
  "{n} МБ": "{n} MB",
  Вложения: "Attachments",
  "скриншоты, фото, видео — перетащите сюда или вставьте ⌘V в текст":
    "screenshots, photos, videos — drop them here or paste with ⌘V into the text",
  "Добавить файл": "Add a file",
  "Выбрать файлы": "Choose files",
  "загружается…": "uploading…",
  "В текст": "Into the text",
  "Удалить {name}": "Delete {name}",
  "Добавить вариант": "Add a variant",
  "Варианты встают рядом в разделе «Варианты». Исполнитель делает тот, что отмечен «✓ выбран».":
    "Variants sit side by side in the “Варианты” section. The runner builds the one marked “✓ выбран”.",
  "Вид варианта": "Variant kind",
  "Фото / видео": "Photo / video",
  Код: "Code",
  Текст: "Text",
  Ссылка: "Link",
  Название: "Name",
  "пусто — «Вариант A», «Вариант B»…": "empty — “Вариант A”, “Вариант B”…",
  "Фото и видео": "Photos and videos",
  Загрузить: "Upload",
  "Загрузить фото или видео": "Upload a photo or video",
  "Загрузите скриншот, фото или видео — или вставьте его ⌘V в текст задачи.":
    "Upload a screenshot, photo or video — or paste it with ⌘V into the task text.",
  Язык: "Language",
  "tsx, css, sql… — для подсветки": "tsx, css, sql… — for highlighting",
  Пояснение: "Note",
  "коротко: чем этот вариант отличается": "briefly: how this variant differs",
  "Этот вариант выбран — исполнитель делает его": "This variant is chosen — the runner builds it",

  // markdown
  "Снять выбор": "Unselect",
  Выбрать: "Choose",
  "Страницы пока нет — нажмите, чтобы создать": "The page does not exist yet — click to create it",
  "Не найдено": "Not found",
} satisfies Dict;
