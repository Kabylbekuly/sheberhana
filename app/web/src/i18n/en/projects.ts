import type { Dict } from "../index.ts";

/**
 * Проекты (pages/projects): список проектов, мастер подключения, настройки проекта, модель по сложности,
 * запасная цепочка и выбор агента. Строки, которые есть и в других файлах словаря, переводятся так же.
 */
export default {
  // список проектов (ProjectsPage.tsx)
  "сначала остановите исполнителей": "stop the runners first",
  "Проект отключён": "Project disconnected",
  "Проект возвращён": "Project restored",
  "Не удалось вернуть проект": "Could not restore the project",
  отключён: "disconnected",
  проверка: "review",
  автослияние: "auto-merge",
  "Действия с проектом {name}": "Actions for project {name}",
  Вернуть: "Return",
  Отключить: "Disconnect",
  Стек: "Stack",
  "Цель: {goal}": "Goal: {goal}",
  "{missing} — поправьте путь в настройках": "{missing} — fix the path in the settings",
  "папка не найдена": "folder not found",
  "ветка: {branch}": "branch: {branch}",
  "· сейчас: {branch}": "· now: {branch}",
  "работают исполнители: {n}": "runners working: {n}",
  Доска: "Board",
  День: "Day",
  "База знаний": "Knowledge base",
  Настройки: "Settings",
  "Отключить проект?": "Disconnect the project?",
  "Отключить проект «{name}»? Он пропадёт из списка и шапки. Репозиторий и задачи не трогаются, проект можно вернуть":
    "Disconnect project “{name}”? It will disappear from the list and the header. The repository and tasks are left untouched; the project can be restored",
  "загрузка…": "loading…",
  "Подключить проект": "Connect a project",
  "Показать отключённые": "Show disconnected",
  "Проектов нет, подключите первый.": "No projects yet — connect the first one.",
  "Все проекты": "All projects",

  // готовность проекта (Readiness.tsx)
  "Добавить описание": "Add a description",
  "Задать цель": "Set a goal",
  "Указать проверку": "Set the check",
  "Написать правила": "Write the rules",
  "Заполнить базу знаний": "Fill in the knowledge base",
  "Добавить агентов": "Add agents",
  "готово {done} из {total}": "done {done} of {total}",
  "Готовность проекта": "Project readiness",
  " — сделано": " — done",
  " — не сделано": " — not done",

  // выбор папки (FolderPicker.tsx)
  "Путь к папке": "Folder path",
  Открыть: "Open",
  Домой: "Home",
  Вверх: "Up",
  "Выбрать эту папку": "Choose this folder",
  "подпапок нет": "no subfolders",
  "Выбрать {name}": "Choose {name}",
  Выбрать: "Choose",
  "показаны первые {n} папок": "showing the first {n} folders",

  // проверка команды check (CheckTryPanel.tsx)
  "Сначала впишите команду check": "Enter the check command first",
  "Нужен абсолютный путь к папке": "An absolute folder path is required",
  "идёт проверка…": "checking…",
  "Проверить команду check сейчас": "Run the check command now",
  "ничего не меняет в проекте и базе": "changes nothing in the project or the database",
  "{status} · код {code} · {seconds} с": "{status} · code {code} · {seconds}s",
  "прервана по времени": "timed out",
  прошла: "passed",
  упала: "failed",

  // перенос задач kit (KitImportPanel.tsx)
  "Перенесено задач: {n}, пропущено: {skipped}": "Tasks moved: {n}, skipped: {skipped}",
  "Перенесено задач: {n}": "Tasks moved: {n}",
  "Перенести задачи из доски kit": "Move tasks from the kit board",
  "уже перенесённые задачи пропускаются, файлы kit не меняются": "tasks already moved are skipped; kit files are not changed",

  // черновик правил (WorkflowDraft.tsx)
  "Не удалось скопировать. Выделите и скопируйте текст вручную.": "Could not copy. Select and copy the text manually.",
  "Черновик правил": "Rules draft",
  "По желанию: проверьте черновик и добавьте его в .sheberhana/WORKFLOW.md главной ветки самостоятельно или отдельной задачей. Сайт не записывает файл в репозиторий.":
    "Optional: review the draft and add it to .sheberhana/WORKFLOW.md on the main branch yourself or with a separate task. The site does not write the file to the repository.",
  Скопировать: "Copy",
  Скопировано: "Copied",

  // разделы и поля формы проекта (ProjectFields.tsx)
  Безопасность: "Security",
  Ошибки: "Errors",
  Тесты: "Tests",
  локально: "locally",
  "через PR на GitHub": "via a PR on GitHub",
  "О проекте": "About",
  Репозиторий: "Repository",
  "Проверка и команды": "Check and commands",
  "Правила для агентов": "Rules for agents",
  "Как работать": "How to work",
  Модели: "Models",
  "Укажите имя проекта": "Enter the project name",
  "Путь должен быть абсолютным — начинаться с «/»": "The path must be absolute — start with “/”",
  "Команда проверки — одна строка": "The check command is a single line",
  "«{path}» — нужен относительный путь внутри репозитория": "“{path}” — a relative path inside the repository is required",
  "Слишком много путей — сократите список": "Too many paths — shorten the list",
  "Путь страницы начинается с «/», например /projects": "The page path starts with “/”, for example /projects",
  "«{path}» — путь страницы должен начинаться с «/»": "“{path}” — the page path must start with “/”",
  "Укажите подпись": "Enter a label",
  "Адрес должен начинаться с http:// или https://": "The address must start with http:// or https://",
  "Число исполнителей — целое от {min} до {max}": "The number of runners is a whole number from {min} to {max}",
  "Потолок — число больше нуля, например 5": "The cap is a number above zero, for example 5",
  заполнен: "filled in",
  пусто: "empty",
  "есть ошибка": "has an error",
  "Разделы настроек": "Settings sections",
  "Например: {example}.": "For example: {example}.",
  "Предложено: {why}": "Suggested: {why}",
  "Например, TypeScript, и Enter": "For example, TypeScript, then Enter",
  "Убрать «{item}» из стека": "Remove “{item}” from the stack",
  Ссылки: "Links",
  "Подпись ссылки {n}": "Link label {n}",
  Подпись: "Label",
  "Адрес ссылки {n}": "Link address {n}",
  "Удалить ссылку {n}": "Delete link {n}",
  "Где живёт проект: репозиторий, макеты, документация. Агент увидит их в справке о проекте. Пусто — агент ссылок не знает.":
    "Where the project lives: repository, mockups, documentation. The agent sees them in the project brief. Empty — the agent knows no links.",
  "Добавить ссылку": "Add a link",
  Название: "Name",
  "Как проект называется на сайте. Пусто нельзя.": "What the project is called on the site. Cannot be empty.",
  Описание: "Description",
  "Что это за проект и для кого. Пусто — агент узнает о проекте только из кода и задачи.":
    "What the project is and who it is for. Empty — the agent learns about the project only from the code and the task.",
  "Языки и фреймворки. Пусто — агент определит стек сам по файлам.":
    "Languages and frameworks. Empty — the agent figures out the stack from the files.",
  "Текущая цель": "Current goal",
  "К чему идёт проект сейчас. Пусто — агент не знает, что важнее в этом спринте.":
    "Where the project is heading now. Empty — the agent doesn't know what matters most this sprint.",
  Папка: "Folder",
  "Абсолютный путь к корню git-репозитория. Без неё проект не работает.":
    "Absolute path to the root of the git repository. The project does not work without it.",
  "Основная ветка": "Main branch",
  "Ветка, в которую вливаются задачи. Пусто — main.": "The branch tasks are merged into. Empty — main.",
  "Проверка (check)": "Check",
  "Команда, по которой задача считается рабочей. Пусто — задачи закрываются без проверки.":
    "The command that proves a task works. Empty — tasks are closed without a check.",
  "Быстрая проверка (у исполнителя)": "Fast check (run by the runner)",
  "Пусто — исполнитель гоняет полную проверку.": "Empty — the runner runs the full check.",
  "Тесты при слиянии": "Tests on merge",
  "Команда идёт один раз на слитом дереве перед вливанием. Пусто — тесты при слиянии не идут. Пример: {example}":
    "The command runs once on the merged tree before merging. Empty — no tests on merge. Example: {example}",
  "Команда подготовки worktree": "Worktree setup command",
  "Служба запускает её в новой рабочей копии задачи (cwd — корень копии) перед исполнителем; предел 10 минут. Пусто — копия берётся как есть. Ошибка или превышение времени ставит задачу на паузу с хвостом вывода. Открытие и сохранение формы команду не запускают. Команда начинает действовать, когда вы сохранили её сами: проверьте предложение, найденное по проекту. Клонирование папок ниже её не отменяет: если клон не удался или lock-файлы различаются, команда всё равно идёт. Примеры: {examples}":
    "The service runs it in the task's new working copy (cwd is the copy root) before the runner; limit 10 minutes. Empty — the copy is used as is. A failure or timeout pauses the task with the output tail. Opening and saving the form never run the command. It takes effect once you save it yourself: review the suggestion found for the project. Cloning the folders below does not cancel it: if a clone fails or lock files differ, the command still runs. Examples: {examples}",
  "Клонировать в рабочую копию": "Clone into the working copy",
  "Папки зависимостей, например node_modules; на macOS копия мгновенная. По одному пути в строке; пусто — ничего не клонировать.":
    "Dependency folders such as node_modules; on macOS the copy is instant. One path per line; empty — clone nothing.",
  "Предпросмотр: команда dev-сервера": "Preview: dev server command",
  "Как запустить сайт задачи в её рабочей копии; {port} заменяется выделенным портом, например npm run dev -- --port {port}. Пусто — вкладки «Предпросмотр» у задач нет.":
    "How to start the task's site in its working copy; {port} is replaced with the assigned port, for example npm run dev -- --port {port}. Empty — tasks have no “Preview” tab.",
  "Предпросмотр: путь страницы": "Preview: page path",
  "Какую страницу открывать после адреса, например /projects. Пусто — корень.":
    "Which page to open after the address, for example /projects. Empty — the root.",
  "Предпросмотр: страницы для снимков": "Preview: pages for screenshots",
  "Пути страниц, которые снимаются до и после у задач сайта, по одному в строке. Пусто — снимается путь страницы или корень.":
    "Page paths captured before and after for site tasks, one per line. Empty — the page path or the root is captured.",
  "Команды для модели": "Commands for the model",
  "Префиксы команд, которые модели можно запускать, по одному в строке. Пусто — только команды движка по умолчанию.":
    "Command prefixes the model may run, one per line. Empty — only the engine's default commands.",
  Правила: "Rules",
  "Как принято работать: стиль, запреты, что не трогать. Пусто — агент следует только задаче.":
    "How work is done here: style, prohibitions, what not to touch. Empty — the agent follows only the task.",
  "Зоны конфликтов": "Conflict zones",
  "Файлы и папки, которые правят многие задачи, по одной в строке. Пусто — задачи могут идти параллельно везде.":
    "Files and folders that many tasks edit, one per line. Empty — tasks can run in parallel everywhere.",
  "Проверка второй моделью": "Review by a second model",
  "Когда исполнитель закрывает задачу, она сначала идёт на проверку второй моделью. Выключено — сразу на ваше решение.":
    "When a runner closes a task, it first goes to review by a second model. Off — straight to your decision.",
  "Линзы проверки": "Review lenses",
  "Все флажки сняты — линзы проверки выключены.": "All boxes are unchecked — review lenses are off.",
  "Узкие проверяющие только на чтение перед проверкой или слиянием. Снимите все флажки, чтобы выключить.":
    "Narrow read-only reviewers before review or merge. Uncheck all boxes to turn them off.",
  "С какой сложности": "From complexity",
  "На задачах этой сложности и выше запускаются выбранные линзы.": "The selected lenses run on tasks of this complexity and above.",
  Слияние: "Merging",
  "Ветка отправляется на GitHub, сервис открывает PR и ждёт зелёного CI и одобрения. Нужен установленный и авторизованный gh.":
    "The branch is pushed to GitHub; the service opens a PR and waits for green CI and approval. Requires gh installed and signed in.",
  "Ветка задачи вливается в основную локально в папке репозитория.":
    "The task branch is merged into the main branch locally in the repository folder.",
  "Вливать без владельца": "Merge without the owner",
  "Вливать в основную ветку сразу после «готово». Выключено — каждое слияние подтверждаете вы.":
    "Merge into the main branch right after “done”. Off — you confirm every merge.",
  "Синхронизировать с GitHub (origin)": "Sync with GitHub (origin)",
  "Перед каждым слиянием сервис подтягивает свежую основную ветку из origin, после — сразу отправляет её туда. Так все видят влитые задачи без ручного git push. Нужен удалённый репозиторий origin и доступ к нему без пароля.":
    "Before each merge the service pulls the latest main branch from origin and pushes it back right after. This way everyone sees merged tasks without a manual git push. Requires an origin remote with passwordless access.",
  "Автоплей — проект сам делает задачи из очереди": "Autoplay — the project works through the queue by itself",
  "Включено — сервис сам запускает исполнителей на задачи из «Новых», в пределах «Исполнителей одновременно», пока очередь не кончится. Задача без списка файлов не запускается. Выключено — исполнителей запускаете вы. Включить можно и кнопкой «Автоплей» на доске.":
    "On — the service starts runners on tasks from “New” itself, within “Runners at once”, until the queue is empty. A task without a file list is not started. Off — you start the runners. You can also turn it on with the “Autoplay” button on the board.",
  "Исполнителей одновременно": "Runners at once",
  "Сколько исполнителей работает в проекте разом, от {min} до {max}. Больше — быстрее, но чаще конфликты слияния.":
    "How many runners work in the project at once, from {min} to {max}. More is faster but merge conflicts are more frequent.",
  "Файлы «только дописывать»": "Append-only files",
  "Общие файлы, куда задачи только добавляют строки: список экспортов, журнал, оглавление. Пересечение по ним не мешает брать задачи одновременно — git сводит такие правки сам. По одному пути в строке; пусто — таких файлов нет.":
    "Shared files that tasks only add lines to: an export list, a log, a table of contents. Overlap on them doesn't stop tasks from running at once — git merges such edits itself. One path per line; empty — there are no such files.",
  "Потолок запуска по умолчанию, $": "Default run cap, $",
  "Сколько можно потратить на один запуск. Пусто — без потолка.": "How much one run may spend. Empty — no cap.",

  // правка проекта и мастер подключения (ProjectFormPage.tsx)
  Сохранено: "Saved",
  Сохранить: "Save",
  "Доска kit": "Kit board",
  "Выбор модели": "Model choice",
  "Что нашли": "What we found",
  "Шаг {n} из {total} · {title}": "Step {n} of {total} · {title}",
  "Папки {path} нет": "Folder {path} does not exist",
  "{path} — не папка": "{path} is not a folder",
  "{path} — не git-репозиторий": "{path} is not a git repository",
  "по разбору репозитория": "from analyzing the repository",
  "корень git-репозитория": "root of the git repository",
  "Перенести задачи из доски kit: новые {new}, пауза {hold}, готово {done}, архив {old}; из work и review — как новые ({work})":
    "Move tasks from the kit board: new {new}, on hold {hold}, done {done}, archive {old}; from work and review — as new ({work})",
  Корень: "Root",
  "Текущая ветка": "Current branch",
  "не определён": "not detected",
  корень: "root",
  "новые {new}, в работе {work}, на проверке {review}, пауза {hold}, готово {done}, архив {old}":
    "new {new}, in progress {work}, in review {review}, on hold {hold}, done {done}, archive {old}",
  нет: "none",
  "Незакоммиченные ({n}): {files}": "Uncommitted ({n}): {files}",
  " и ещё {n}": " and {n} more",
  "Агенты читают её перед работой: что строим и как принято.": "Agents read it before work: what we're building and how things are done.",
  "Запустить исполнителей": "Start runners",
  "Без исполнителей некому брать задачи проекта.": "Without runners, nobody takes the project's tasks.",
  "Составить первый план": "Make the first plan",
  "Напишите обычным текстом, что нужно, — техлид разобьёт на задачи.":
    "Write in plain text what you need — the tech lead will break it into tasks.",
  "Открыть доску": "Open the board",
  "Сразу к задачам проекта.": "Straight to the project's tasks.",
  "Проект «{name}» подключён. Что дальше": "Project “{name}” is connected. What's next",
  "Проект подключён, но задачи kit не перенесены:": "The project is connected, but the kit tasks were not moved:",
  "{path} — подпапка репозитория, подключите корень: {root}": "{path} is a subfolder of a repository; connect the root: {root}",
  "Проект подключён, но автозапуск исполнителя не включён — включите его в настройках проекта":
    "The project is connected, but runner autostart is not on — turn it on in the project settings",
  "Проект подключён, но синхронизация с origin не включена — включите её в настройках проекта":
    "The project is connected, but sync with origin is not on — turn it on in the project settings",
  "Проект подключён": "Project connected",
  "Выберите корень git-репозитория — сервис осмотрит его и предложит настройки.":
    "Choose the root of a git repository — the service will inspect it and suggest settings.",
  "осмотр папки…": "inspecting the folder…",
  "Взять корень {root}": "Use root {root}",
  "Папка уже подключена как проект {link}": "The folder is already connected as project {link}",
  " (отключён — верните его в списке проектов)": " (disconnected — restore it in the project list)",
  "Файлы в папке sheberhana/ репозитория не меняются.": "Files in the repository's sheberhana/ folder are not changed.",
  Назад: "Back",
  Подключить: "Connect",

  // модель по сложности и выбор агента (ProjectRouting.tsx)
  проект: "project",
  общее: "shared",
  "по умолчанию движка": "engine default",
  "Правила сохранены": "Rules saved",
  "как в общих: {model}": "as in shared: {model}",
  "как в общих: модель движка по умолчанию": "as in shared: engine default model",
  "Число от 1 до 10 или пусто": "A number from 1 to 10, or empty",
  "Повышать после N неудач подряд": "Escalate after N failures in a row",
  "как в общих ({n})": "as in shared ({n})",
  "Пусто — как в общих ({n}). От 1 до 10.": "Empty — as in shared ({n}). From 1 to 10.",
  "Сохранить правила": "Save rules",
  "Общие правила": "Shared rules",
  "Сейчас действует": "In effect now",
  "модель движка по умолчанию": "engine default model",
  "Порог повышения": "Escalation threshold",
  Выключено: "Off",
  "исполнитель работает без агента, модель — по правилам сложности, как раньше":
    "the runner works without an agent; the model follows the complexity rules, as before",
  "Агент по роли": "Agent by role",
  "агент роли по области задачи на той модели, что выбрали правила сложности; такого нет — без агента":
    "an agent of the role for the task's area, on the model the complexity rules picked; if there is none — no agent",
  "Чередование моделей": "Model rotation",
  "агенты роли по очереди: сначала движок, загруженный меньше (занятые сессии или доля лимита), затем тот, кто дольше всех не брал задачу этой сложности":
    "the role's agents take turns: first the least loaded engine (busy sessions or share of the limit), then the one that has gone longest without a task of this complexity",
  "Область «{area}»: латиница в верхнем регистре, цифры и _, начинается с буквы":
    "Area “{area}”: uppercase Latin letters, digits and _, starting with a letter",
  "Область {area} указана дважды": "Area {area} is listed twice",
  "Для области {area} не выбрана роль": "No role chosen for area {area}",
  "Выбор агента сохранён": "Agent choice saved",
  "{role} (нет такой роли)": "{role} (no such role)",
  "— выберите роль —": "— choose a role —",
  "Кто работает над задачей": "Who works on the task",
  "Область → роль": "Area → role",
  "Область задачи → роль": "Task area → role",
  "Исполнитель берёт агентов этой роли. Области, которой нет в таблице, — роль {role}. Проверку берут агенты роли devlead, а нет их — любой проверяющий.":
    "The runner takes agents of this role. An area not in the table gets the {role} role. Reviews go to devlead agents, or to any reviewer if there are none.",
  "Таблица пуста: все области — {role}.": "The table is empty: all areas — {role}.",
  Область: "Area",
  "Роль для {area}": "Role for {area}",
  "Роль для области": "Role for the area",
  "Убрать область {area}": "Remove area {area}",
  Убрать: "Remove",
  "Добавить область": "Add an area",
  "Сохранить выбор агента": "Save agent choice",
  "Таблица по умолчанию": "Default table",
  "Выбор агента": "Agent choice",

  // запасная цепочка (ProjectFallback.tsx)
  "Как в общих настройках": "As in shared settings",
  "использовать общую запасную цепочку сервиса": "use the service's shared fallback chain",
  "Своя цепочка": "Own chain",
  "задать отдельный порядок движков и число попыток для этого проекта":
    "set a separate engine order and number of attempts for this project",
  "1 попытка на звено": "1 attempt per link",
  "{n} попытки на звено": "{n} attempts per link",
  "своя цепочка проекта": "the project's own chain",
  "из общих настроек": "from shared settings",
  "Цепочка сохранена": "Chain saved",
  "Сейчас действует: {source} — {chain}": "In effect now: {source} — {chain}",
  "порядок по умолчанию, {retries}": "default order, {retries}",
  "Источник цепочки": "Chain source",
  "Действующие звенья (из общих настроек)": "Links in effect (from shared settings)",
  "Звеньев нет — порядок {order}.": "No links — order {order}.",
  "Звенья из общих настроек": "Links from shared settings",
  "Попыток на звено: {n}": "Attempts per link: {n}",
  "Цепочка не сохранена": "Chain not saved",
  "Сохранить цепочку": "Save chain",
  "Общая цепочка": "Shared chain",
  "Запасная цепочка": "Fallback chain",
  "Куда уходит задача, если движок упал, вышел, не закрыв задачу, или упёрся в лимит: звенья пробуются сверху вниз.":
    "Where a task goes if the engine crashed, exited without closing the task, or hit a limit: links are tried top to bottom.",
  "загрузка цепочки…": "loading the chain…",
} satisfies Dict;
