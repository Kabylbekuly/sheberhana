/** Выдуманный проект для живого демо: TaskNest — заметки и задачи, сервер на Node и сайт на React. */

export const PROJECT = {
  name: "tasknest",
  description: "TaskNest — небольшое приложение заметок и задач: сервер на Node с SQLite и сайт на React. Демо-проект Sheberhana.",
  stack: ["Node.js 24", "SQLite", "React 19", "Vite", "Vitest"],
  goal: "Заметки, которые открываются мгновенно и не теряются: поиск, теги, работа без сети.",
  rules: "1) Каждая задача — с тестом на новый случай. 2) Сервер и сайт — разными задачами. 3) Без новых зависимостей без нужды.",
};

export const REPO_FILES: Record<string, string> = {
  "README.md": "# TaskNest\n\nЗаметки и задачи: сервер на Node, сайт на React.\n\n```bash\nnpm install\nnpm test\nnpm run dev\n```\n",
  "package.json": `${JSON.stringify({ name: "tasknest", version: "0.1.0", type: "module", scripts: { test: "vitest run", dev: "vite" } }, null, 2)}\n`,
  "src/server.ts": "import { createServer } from 'node:http';\n// TODO: маршруты заметок\n",
  "src/store.ts": "export interface Note { id: number; title: string; body: string }\n",
  "src/web/App.tsx": "export function App() {\n  return <main>TaskNest</main>;\n}\n",
  "test/store.test.ts": "import { test } from 'vitest';\ntest('заглушка', () => {});\n",
};

export interface DemoTask {
  id: string;
  title: string;
  priority: "P0" | "P1" | "P2" | "P3";
  complexity: "easy" | "normal" | "hard";
  estimate?: number;
  scope: string[];
  depends?: string[];
  goal: string;
  todo: string[];
  done: string[];
  /** Исполнитель встаёт на паузу с этим вопросом. */
  question?: string;
  /** Остаётся «в работе» на снимке. */
  live?: boolean;
  /** Создаётся после того, как исполнители разошлись: на доске — «новая». */
  later?: boolean;
}

export const TASKS: DemoTask[] = [
  {
    id: "SPR-1-SERVER-STORE_SQLITE",
    title: "Хранение заметок в SQLite",
    priority: "P0",
    complexity: "normal",
    estimate: 40,
    scope: ["src/store.ts", "test/store.test.ts"],
    goal: "Заметки переживают перезапуск сервера: хранятся в SQLite, а не в памяти.",
    todo: ["таблица notes с миграцией", "createNote, listNotes, deleteNote", "тест на перезапуск"],
    done: ["заметка видна после перезапуска", "тесты проходят"],
  },
  {
    id: "SPR-1-SERVER-NOTES_API",
    title: "API заметок: создать, список, удалить",
    priority: "P0",
    complexity: "normal",
    estimate: 45,
    scope: ["src/server.ts", "src/api/notes.ts"],
    depends: ["SPR-1-SERVER-STORE_SQLITE"],
    goal: "Сайт работает с заметками через JSON API.",
    todo: ["GET/POST/DELETE /api/notes", "проверка тела запроса", "коды ошибок 400 и 404"],
    done: ["три маршрута отвечают по схеме", "тест на каждый маршрут"],
  },
  {
    id: "SPR-1-WEB-NOTES_LIST",
    title: "Список заметок на сайте",
    priority: "P1",
    complexity: "easy",
    estimate: 25,
    scope: ["src/web/NotesList.tsx"],
    goal: "На главной видно все заметки, новые сверху.",
    todo: ["компонент списка", "пустое состояние", "загрузка из API"],
    done: ["список совпадает с API", "пустой список — подсказка «создайте первую заметку»"],
  },
  {
    id: "SPR-1-WEB-EDITOR",
    title: "Редактор заметки с автосохранением",
    priority: "P1",
    complexity: "normal",
    estimate: 50,
    scope: ["src/web/Editor.tsx"],
    goal: "Текст заметки сохраняется сам, через секунду после последней правки.",
    todo: ["поле заголовка и текста", "сохранение с задержкой 1 с", "отметка «сохранено»"],
    done: ["правка не теряется при закрытии вкладки", "тест на задержку сохранения"],
  },
  {
    id: "SPR-2-SERVER-SEARCH",
    title: "Поиск по заметкам",
    priority: "P1",
    complexity: "normal",
    estimate: 35,
    scope: ["src/api/search.ts"],
    goal: "Поиск по заголовку и тексту отвечает быстрее 50 мс на 10 000 заметок.",
    todo: ["индекс FTS5", "маршрут GET /api/search?q=", "подсветка совпадений"],
    done: ["замер на 10 000 заметок", "тест на подсветку"],
  },
  {
    id: "SPR-2-WEB-DARK_THEME",
    title: "Тёмная тема",
    priority: "P2",
    complexity: "easy",
    estimate: 20,
    scope: ["src/web/theme.css"],
    goal: "Сайт следует теме системы и переключается вручную.",
    todo: ["переменные цветов", "переключатель в шапке"],
    done: ["контраст текста не ниже 4.5:1"],
  },
  {
    id: "SPR-2-SERVER-TAGS",
    title: "Теги у заметок",
    priority: "P2",
    complexity: "normal",
    estimate: 40,
    scope: ["src/api/tags.ts"],
    goal: "Заметки можно помечать тегами и отбирать по ним.",
    todo: ["таблица тегов", "маршруты тегов", "отбор заметок по тегу"],
    done: ["тест на отбор по двум тегам"],
    question: "Теги — свободный текст (любое слово) или только из списка, который заводит владелец? От этого зависит схема таблицы.",
  },
  {
    id: "SPR-2-SERVER-SYNC_TABS",
    title: "Синхронизация между вкладками",
    priority: "P1",
    complexity: "normal",
    estimate: 45,
    scope: ["src/sync.ts"],
    goal: "Правка в одной вкладке сразу видна в другой.",
    todo: ["BroadcastChannel", "слияние правок по времени"],
    done: ["две вкладки показывают одно и то же"],
    live: true,
  },
  {
    id: "SPR-3-WEB-SHORTCUTS",
    title: "Горячие клавиши ⌘K и ⌘N",
    priority: "P2",
    complexity: "easy",
    estimate: 20,
    scope: ["src/web/shortcuts.ts"],
    depends: ["SPR-2-SERVER-TAGS"],
    goal: "⌘K открывает поиск, ⌘N — новую заметку.",
    todo: ["обработчик клавиш", "подсказки в меню"],
    done: ["клавиши не мешают вводу в поле"],
    later: true,
  },
  {
    id: "SPR-3-SERVER-EXPORT_MD",
    title: "Экспорт заметок в Markdown",
    priority: "P3",
    complexity: "easy",
    estimate: 30,
    scope: ["src/api/export.ts"],
    depends: ["SPR-2-SERVER-TAGS"],
    goal: "Все заметки скачиваются одним архивом .md-файлов.",
    todo: ["маршрут GET /api/export", "имя файла из заголовка"],
    done: ["архив открывается, заметок столько же"],
    later: true,
  },
  {
    id: "SPR-3-WEB-OFFLINE",
    title: "Работа без сети",
    priority: "P2",
    complexity: "hard",
    estimate: 90,
    scope: ["src/web/offline.ts"],
    depends: ["SPR-2-SERVER-SYNC_TABS"],
    goal: "Заметки читаются и правятся без сети, правки уходят на сервер при появлении связи.",
    todo: ["service worker", "очередь правок", "разрешение конфликтов"],
    done: ["правка без сети доходит до сервера после восстановления"],
    later: true,
  },
];

export const CHAT = [
  {
    ask: "Поиск на 10 000 заметок тормозит. Что предлагаешь сделать и сколько задач это займёт?",
    answer: [
      "Посмотрел `src/api/search.ts`: сейчас поиск идёт `LIKE '%…%'` по двум полям, без индекса — на 10 000 заметок это полный проход таблицы.",
      "",
      "Предлагаю две задачи:",
      "1. **SERVER — индекс FTS5.** Виртуальная таблица `notes_fts`, триггеры на вставку и правку, маршрут `/api/search` читает из неё. Оценка — 35 минут.",
      "2. **WEB — подсветка совпадений.** Сервер отдаёт отрывок с метками `<mark>`, сайт показывает его в списке. Оценка — 25 минут.",
      "",
      "Первая не зависит от второй; вторая ждёт формат отрывка из первой. Завести?",
    ].join("\n"),
  },
  {
    ask: "Да, заводи обе. И добавь замер скорости в критерии.",
    answer: [
      "Завёл **SPR-2-SERVER-SEARCH** с критерием «замер на 10 000 заметок быстрее 50 мс». Подсветку добавил в ту же задачу — формат отрывка проще согласовать в одном месте.",
      "",
      "Исполнитель уже взял задачу; когда она пройдёт проверку и вольётся, напишу сюда.",
    ].join("\n"),
  },
];

export const KB_PAGES = [
  {
    title: "Обзор проекта",
    kind: "free",
    body: [
      "TaskNest — заметки и задачи для одного человека.",
      "",
      "## Части",
      "- **Сервер** (`src/server.ts`, `src/api/`) — JSON API на Node, хранение в SQLite.",
      "- **Сайт** (`src/web/`) — React, сборка Vite.",
      "",
      "## Как запускать",
      "```bash",
      "npm install",
      "npm test",
      "npm run dev",
      "```",
    ].join("\n"),
  },
  {
    title: "Архитектура хранения",
    kind: "free",
    body: [
      "Заметки лежат в одной таблице `notes`; поиск — виртуальная таблица FTS5 `notes_fts`, её держат в актуальном состоянии триггеры.",
      "",
      "Миграции — только вперёд: новая миграция добавляет схему, старые не правятся.",
    ].join("\n"),
  },
  {
    title: "Правила для исполнителей",
    kind: "free",
    body: "1. Каждая задача — с тестом на новый случай.\n2. Сервер и сайт — разными задачами.\n3. Новые зависимости — только с объяснением в «Итоге».\n",
  },
];

export const DECISIONS = [
  {
    title: "Поиск — FTS5, а не внешний движок",
    context: "Нужен быстрый поиск по 10 000+ заметок на одной машине.",
    decision: "Встроенный в SQLite FTS5: без отдельного сервиса и без новых зависимостей.",
    alternatives: "Meilisearch, Elasticsearch — отдельный процесс и память.",
    consequences: "Индекс обновляют триггеры; ранжирование — bm25.",
  },
];

export const ROADMAP = [
  "# Дорожная карта TaskNest",
  "",
  "## Версии",
  "",
  "### v0.1 «Заметки» — создать, найти, не потерять",
  "",
  "- Готово, когда: заметка переживает перезапуск, поиск отвечает быстрее 50 мс на 10 000 заметок.",
  "",
  "### v0.2 «Порядок» — теги и горячие клавиши",
  "",
  "- Готово, когда: заметки отбираются по тегам, ⌘K открывает поиск.",
  "",
  "### v0.3 «Без сети» — работа офлайн",
  "",
  "- Готово, когда: правка без сети доходит до сервера после восстановления связи.",
  "",
].join("\n");
