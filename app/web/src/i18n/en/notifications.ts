import type { Dict } from "../index.ts";

/** Уведомления: лента (pages/notifications), настройки каналов, тихие часы, браузер и Telegram. */
export default {
  // виды событий (NOTIFICATION_KIND_LABEL)
  "Вопрос агента": "Agent question",
  Сбой: "Failure",
  "Готово к приёмке": "Ready for acceptance",
  Влито: "Merged",
  "Запас на исходе": "Quota running low",
  "Исполнители закончили": "Runners finished",
  "Оркестр ждёт решения": "Orchestra awaits a decision",
  "Сводка чата": "Chat digest",

  // лента и строка уведомления
  Уведомления: "Notifications",
  "Только непрочитанные": "Unread only",
  "Прочитать все": "Mark all as read",
  "Прочитать все ({n})": "Mark all read ({n})",
  Настройки: "Settings",
  "Непрочитанных нет": "No unread notifications",
  "Уведомлений пока нет": "No notifications yet",
  "Все уведомления прочитаны.": "All notifications are read.",
  "Сюда попадают вопросы агентов, сбои, задачи на приёмку и другие события по правилам на странице «Уведомления».":
    "Agent questions, failures, tasks ready for acceptance and other events land here, following the rules on the “Notifications” page.",
  "Показать ещё": "Show more",
  "Проект {id}": "Project {id}",
  "Не удалось отметить прочитанными": "Couldn't mark as read",
  "Не прочитано: ": "Unread: ",

  // разрешение браузера
  разрешены: "granted",
  "запрещены в браузере": "blocked in the browser",
  "ещё не разрешены": "not granted yet",
  "браузер их не поддерживает": "this browser doesn't support them",
  "Уведомления браузера": "Browser notifications",
  "Приходят, только когда вкладка SHEBERHANA свёрнута или скрыта, и только для событий с отмеченным столбцом «Браузер».":
    "Delivered only when the SHEBERHANA tab is minimized or hidden, and only for events with the “Browser” column checked.",
  "Сейчас в этом браузере: {state}": "In this browser right now: {state}",
  " — разрешить можно в настройках сайта в браузере.": " — you can allow them in the browser's site settings.",
  "Разрешить уведомления браузера": "Allow browser notifications",
  "SHEBERHANA: проверка уведомлений": "SHEBERHANA: notification test",
  "Так будет выглядеть уведомление": "This is what a notification will look like",
  "Тестовое уведомление отправлено": "Test notification sent",
  Проверить: "Check",

  // таблица правил
  "Куда слать": "Where to send",
  "Виды событий и каналы": "Event kinds and channels",
  Событие: "Event",
  "В приложении": "In the app",
  Браузер: "Browser",
  "чат не привязан — {link}": "no chat linked — {link}",
  подключить: "connect",
  "{label}: в приложении (всегда)": "{label}: in the app (always)",
  "{label}: браузер": "{label}: browser",
  "{label}: Telegram": "{label}: Telegram",
  "Лента в приложении получает все события.": "The in-app feed receives every event.",
  " В Telegram уходят события с отмеченным столбцом.": " Telegram receives events with the column checked.",
  " Столбец «Telegram» откроется, когда в блоке «Telegram» выше будет привязан чат.":
    " The “Telegram” column unlocks once a chat is linked in the “Telegram” block above.",

  // тихие часы и проекты
  Сохранено: "Saved",
  "Время в виде ЧЧ:ММ": "Time as HH:MM",
  "Тихие часы": "Quiet hours",
  "Молчать в тихие часы": "Stay silent during quiet hours",
  "Браузер и Telegram молчат; лента в приложении пополняется как обычно. Можно через полночь: 23:00–08:00.":
    "Browser and Telegram stay silent; the in-app feed fills as usual. Can cross midnight: 23:00–08:00.",
  С: "From",
  До: "To",
  "ЧЧ:ММ": "HH:MM",
  Проекты: "Projects",
  "Уведомления приходят по всем проектам. Отметьте проекты, чтобы получать только по ним.":
    "Notifications arrive for all projects. Check projects to get them only for those.",
  "Уведомления приходят только по отмеченным проектам.": "Notifications arrive only for the checked projects.",
  "Не удалось загрузить список проектов.": "Couldn't load the project list.",
  "Проектов пока нет.": "No projects yet.",
  "Все проекты": "All projects",
  Сохранить: "Save",
  "Какие события куда слать и когда молчать. Все уведомления — в колокольчике в шапке и на странице {link}.":
    "Which events go where and when to stay silent. All notifications are in the header bell and on the {link} page.",
  "«Все уведомления»": "“All notifications”",

  // Telegram
  готово: "done",
  "Токен сохранён": "Token saved",
  "Пробное сообщение отправлено — проверьте Telegram": "Test message sent — check Telegram",
  "Telegram отключён": "Telegram disconnected",
  "Вставьте токен бота": "Paste the bot token",
  "Ожидается токен вида 123456:ABC… от @BotFather": "Expected a token like 123456:ABC… from @BotFather",
  "имя неизвестно": "name unknown",
  "не подключён": "not connected",
  "бот сохранён, чат не привязан": "bot saved, no chat linked",
  "ждём сообщение боту": "waiting for a message to the bot",
  "чат привязан": "chat linked",
  "Бот присылает уведомления по событиям с отмеченным столбцом «Telegram»; на вопрос агента можно ответить прямо в чате.":
    "The bot sends notifications for events with the “Telegram” column checked; you can answer an agent's question right in the chat.",
  "Токен бота": "Bot token",
  "Бот: {bot} — токен сохранён на сервере.": "Bot: {bot} — the token is stored on the server.",
  "Заменить токен": "Replace token",
  "Выдаёт @BotFather. Хранится только на сервере: сайт его не запоминает и обратно не показывает.":
    "Issued by @BotFather. Stored only on the server: the site neither remembers it nor shows it back.",
  "Сохранить токен": "Save token",
  Отмена: "Cancel",
  "Привязка чата": "Chat linking",
  "Сначала сохраните токен бота.": "Save the bot token first.",
  "Чат привязан: бот пишет в него.": "Chat linked: the bot writes to it.",
  "Напишите боту {bot}: {command}": "Message the bot {bot}: {command}",
  "Открыть бота в Telegram": "Open the bot in Telegram",
  "— код подставится сам.": "— the code fills in automatically.",
  "Ждём сообщение… Код одноразовый, действует до {time}.": "Waiting for the message… The code is single-use and valid until {time}.",
  "Код больше не действует — получите новый.": "The code is no longer valid — get a new one.",
  "Код уже выдан, ждём сообщение боту. Если код потерян — получите новый.":
    "A code was already issued, waiting for a message to the bot. If the code is lost — get a new one.",
  "Получите код и отправьте его боту — так он узнает, в какой чат писать.":
    "Get a code and send it to the bot — that's how it learns which chat to write to.",
  "Получить новый код": "Get a new code",
  "Получить код": "Get a code",
  Проверка: "Check",
  "Бот пришлёт в чат пробное сообщение.": "The bot will send a test message to the chat.",
  "Станет доступна, когда чат будет привязан.": "Available once a chat is linked.",
  "Проверить Telegram": "Check Telegram",
  "Последняя ошибка отправки{when}: {error}": "Last send error{when}: {error}",
  Отключить: "Disconnect",
  "Отключить Telegram?": "Disconnect Telegram?",
  "Токен бота и привязка чата будут удалены с сервера. Отметки в столбце «Telegram» сохранятся, но сообщения уходить перестанут.":
    "The bot token and chat link will be removed from the server. Checks in the “Telegram” column stay, but messages will stop going out.",
} satisfies Dict;
