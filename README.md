# Sheberhana

[![CI](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml/badge.svg)](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml)

**[Live demo](https://kabylbekuly.github.io/sheberhana/demo/)** — the real site in your browser on a made-up project,
nothing is saved · **[About](https://kabylbekuly.github.io/sheberhana/)**

*Шеберхана* — по-казахски «мастерская».

**English.** Sheberhana is a local, single-user "AI factory": one task board for all your projects. You put tasks on the
board; AI agents (Claude Code CLI today) pick them up, each working in its own git branch and worktree inside a sandbox;
finished work is checked by review "lenses" and merged through a queue. Each project has a chat where you talk to a main
model and get critique from roles on different models; agreed work becomes tasks on the board. Runs as a launchd service
on macOS with SQLite, Node.js 24 and a React site on `http://127.0.0.1:4310`. The documentation and UI are in Russian.

Status: personal project, used daily by its author; expect rough edges. Licensed under MIT (see [LICENSE](LICENSE)).

---

Одна панель задач на все ваши проекты. Задачи ставятся на доске, агенты (сейчас — Claude через CLI) берут их,
каждый работает в своей ветке и своей рабочей копии, готовое проверяется и вливается по очереди.
Модель выбирается по сложности задачи, расход записывается по каждому запуску.

## Требования

- Node.js 24 или новее;
- git;
- Claude CLI (`claude`), в котором выполнен вход.

## Установка

```bash
git clone <адрес репозитория> sheberhana
cd sheberhana/app
npm link
sheberhana install
```

`npm link` кладёт команду `sheberhana` в PATH (без него вызывайте `bin/sheberhana install` из папки `app/`).
`sheberhana install` сам проверяет Node, ставит зависимости, собирает сайт, регистрирует службу launchd (macOS),
запускает её и открывает сайт. Команду можно повторять.

Сайт и сервис — на одном адресе `http://127.0.0.1:4310`, только с этого компьютера. Служба поднимается сама
при входе в систему и после падения: терминал держать открытым не нужно.

## Каждый день

| Команда | Что делает |
| --- | --- |
| `sheberhana status` | работает ли сервис, версия, сколько исполнителей занято |
| `sheberhana open` | открыть сайт в браузере |
| `sheberhana update` | `git pull`, зависимости, сборка, перезапуск; база не теряется |
| `sheberhana stop` / `start` / `restart` | остановить, запустить, перезапустить сервис |
| `sheberhana logs` | последние строки лога (`-f` — следить) |
| `sheberhana uninstall` | убрать службу; данные остаются |

`update`, `stop`, `restart` отказывают, если перезапуск оборвёт работу (есть живые исполнители или невлитые
задачи), и называют их; `--force` — не проверять. Подробности — в [app/README.md](app/README.md).

Для разработки: `cd app && npm ci && npm run dev` — сайт с горячей перезагрузкой на `http://127.0.0.1:4311`.

## Первый проект

1. Подключите репозиторий через мастер на сайте: он осмотрит папку и предложит проверку и команды подготовки.
2. Создайте задачу.
3. Запустите агента — он возьмёт задачу, сделает её в своей ветке, а результат пройдёт проверку и слияние.

## Уведомления в Telegram

1. Создайте бота у @BotFather и сохраните его токен: `PUT /api/notifications/telegram {"token": "…"}`.
2. Получите код: `POST /api/notifications/telegram/pair` и отправьте боту `/start <код>` (или откройте ссылку из ответа).
3. Проверьте: `POST /api/notifications/telegram/test` — придёт пробное сообщение.

Ответ (reply) на сообщение с вопросом агента уходит в журнал задачи и снимает её с паузы; `/status` — кто работает и что ждёт.
Подробнее — в [docs/MCP.md](docs/MCP.md#уведомления-в-telegram).

## Оценка сложности моделью Jev

Сложность новой задачи (лёгкая / обычная / сложная) сначала считается формулой по признакам, а если есть ключ
[TypeSafe](https://console.typesafe.ai/keys) — её уточняет модель Jev (вопрос-выбор через `POST https://api.typesafe.ai/v1/systemone`).

1. Положите ключ в файл: `printf '%s' '<ключ>' > ~/.sheberhana/typesafe-key && chmod 600 ~/.sheberhana/typesafe-key`.
   Перезапуск не нужен: файл читается при каждой оценке.
2. Jev меняет только сложность, которую никто не задал руками, и только пока задача в `draft`/`new`;
   в журнал задачи пишется «сложность уточнена: …» или «сложность подтверждена: …».
3. Нет файла, ошибка сети или уверенность ниже 50% — остаётся оценка формулой; ошибки — в `server.log`.

Тот же ключ включает ещё четыре решения Jev. Без ключа или при неуверенном ответе всё работает как раньше.

| Где | Что решает Jev | Порог |
| --- | --- | --- |
| Ответ текстом или голосом в Telegram на вопрос с вариантами | какой вариант выбран («давай второй») — записывается как нажатие кнопки | 70% |
| Исполнитель вышел, не закрыв задачу | ждёт ответа владельца → пауза-вопрос; сбой окружения → пауза без повтора и без счёта в неудачи модели | 70% |
| Находки линз строже minor | не дефект этого изменения → понижается до minor, задача не возвращается | 80% |
| Тихие часы | срочно ли будить: вопрос, сбой или ожидание оркестра уходит в Telegram и браузер с пометкой «🔔 Срочно» | 70% |

Каждое решение Jev видно в журнале задачи с пометкой «оценка Jev» и уверенностью.

## Где лежат данные

В `~/.sheberhana` (база, настройки, локальный токен, токен бота Telegram `telegram-token`, лог сервиса `server.log`).
Копии базы — в `~/.sheberhana/backups/`: суточные и одна перед каждой миграцией; папку можно сменить переменной
`SHEBERHANA_BACKUP_DIR`, например на путь вне компьютера. `sheberhana update` и `sheberhana uninstall` базу не трогают.
Чтобы вернуть копию: `sheberhana stop`, убрать `sheberhana.db`, `sheberhana.db-wal` и `sheberhana.db-shm`, положить копию как `sheberhana.db`, `sheberhana start`.

## Версии

Номер версии один — `version` в `app/package.json` (его же читают `GET /api/health` и подвал меню; в пакетах `server`, `web`, `shared` он такой же, тест следит).
## Документы

- [app/README.md](app/README.md) — команды, адреса, API;
- [docs/MCP.md](docs/MCP.md) — Sheberhana для Claude и других ИИ: MCP и API;
- [docs/WORK-DOC.md](docs/WORK-DOC.md) — рабочий документ: абзацы связаны с задачами;
- [docs/DESIGN.md](docs/DESIGN.md) и [docs/GLOSSARY.md](docs/GLOSSARY.md) — дизайн и словарь сайта.

## Лицензия

MIT — см. [LICENSE](LICENSE).
