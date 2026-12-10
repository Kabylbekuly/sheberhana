# sheberhana для Claude и других ИИ: MCP и API

Сервис sheberhana (`app/server`, порт 4310) отдаёт два входа для внешних ИИ:

- **MCP** — `POST http://127.0.0.1:4310/mcp` (Streamable HTTP, ответы JSON, без сессий) и stdio-мост
  `app/server/src/mcp/stdio.ts` для клиентов, которые умеют только запускать команду.
- **REST API** — `http://127.0.0.1:4310/api/...`, его же использует сайт.

Оба принимают локальный токен: `Authorization: Bearer $(cat ~/.sheberhana/token)`. Сервис слушает только 127.0.0.1,
поэтому подключаться можно с этого компьютера. Чтобы появился `/mcp`, сервис нужно перезапустить с этим кодом.

## Подключение

Рекомендуемый способ — stdio-мост: токен он читает сам из `~/.sheberhana/token`, в настройки клиента токен не попадает.

**Claude Code**

```bash
claude mcp add --scope user sheberhana -- node /path/to/sheberhana/app/server/src/mcp/stdio.ts
```

или напрямую по HTTP (токен окажется в `~/.claude.json`):

```bash
claude mcp add --scope user --transport http sheberhana http://127.0.0.1:4310/mcp --header "Authorization: Bearer $(cat ~/.sheberhana/token)"
```

**Claude Desktop** — `~/Library/Application Support/Claude/claude_desktop_config.json`
(путь к node — абсолютный: у приложения нет PATH из nvm):

```json
{
  "mcpServers": {
    "sheberhana": {
      "command": "/path/to/node",
      "args": ["/path/to/sheberhana/app/server/src/mcp/stdio.ts"]
    }
  }
}
```

**Cursor, Windsurf, Codex CLI, Gemini CLI и другие** — та же пара `command` + `args`, что у Claude Desktop,
в их файле MCP-серверов (Cursor: `~/.cursor/mcp.json`; Codex: `~/.codex/config.toml`, раздел `[mcp_servers.sheberhana]`).
Клиенты с поддержкой HTTP-серверов можно направить на `http://127.0.0.1:4310/mcp` с заголовком `Authorization`.

Переменные моста: `SHEBERHANA_URL` (по умолчанию `http://127.0.0.1:4310`), `SHEBERHANA_HOME` (`~/.sheberhana`), `SHEBERHANA_TOKEN`
(вместо файла токена).

## Инструменты

| Группа | Инструменты |
|---|---|
| Проекты | `list_projects`, `get_project`, `create_project`, `update_project`, `set_autoplay` |
| Задачи | `list_tasks`, `get_task`, `create_task`, `update_task`, `mark_ready`, `add_note`, `hold_task`, `resume_task`, `answer_task`, `archive_task`, `start_task`, `return_task` |
| Планы | `quick_task` (пара строк → техлид пишет задачу с подзадачами), `create_plan`, `list_plans`, `get_plan`, `approve_plan`, `discard_plan` |
| Исполнители | `start_runners`, `list_runners`, `stop_runners`, `attention` |
| База знаний | `list_kb`, `search_kb`, `get_kb_page`, `create_kb_page`, `update_kb_page` |

Каждый инструмент — тонкая обёртка над запросом к REST API (`app/server/src/mcp/tools.ts`), поэтому проверки,
ошибки и события те же, что у сайта. Схемы аргументов берутся из `@sheberhana/shared`. Новый инструмент — одна запись
в `MCP_TOOLS`.

Вопросы агентов: агент задаёт их командой доски `sheber ask ID "вопрос" ["вариант 1" … до 4]` (задача уходит на паузу).
`attention` отдаёт у пауз `question` (одна строка; у старых пауз — догадка по тексту или `null`), `options`, `details`
и `blocks` — сколько задач в new/draft ждут эту прямо или через цепочку `depends_on`; вопросы идут первыми, по убыванию
`blocks`. Сбой исполнителя («завершился, не закрыв задачу» и т. п.) приходит отдельным видом `stalled` с `engine`,
`model` и `changed_files` (изменённых файлов в рабочей копии) и стоит в конце списка. `answer_task` с `option`
(номер с 1) и/или `text` пишет в журнал «владелец: …» и снимает задачу с паузы.

Автоплей со сроком: `set_autoplay {project_id, enabled, until?}` (уровень manage; при режиме ключа `ask` — запрос владельцу,
срок проверяется заново при исполнении). `until` — либо ISO 8601 **с Z или смещением** пояса
(`2026-12-10T22:00:00+05:00`; голое время `22:00` и дата без пояса не принимаются, срок должен быть в будущем), либо
литерал `evening` («до вечера», как в «Осмотре»: 21:00, а уже вечером — ещё два часа). Без `until` включение бессрочное;
`enabled: false` вместе с `until` нельзя. Повторное включение заменяет срок. Автоплей выключается сам не позднее минуты
после срока (идущая задача не обрывается). Тот же контракт у REST: `GET/PUT /api/projects/:pid/autoplay` →
`{"enabled": true, "until": "2026-12-10T17:00:00Z"}` (`until` — ISO UTC или `null`); PUT — только владелец и MCP.

Пример разговора: «В проекте sheberhana заведи задачу: на странице проекта показать число открытых вопросов» →
ИИ вызывает `list_projects`, затем `quick_task`, показывает план (`get_plan`) и по вашему слову — `approve_plan`.

## REST API напрямую

```bash
TOKEN=$(cat ~/.sheberhana/token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4310/api/projects
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"SPR-30-SERVER-ADD_X","title":"…","scope":["app/server/src/x.ts"],"body":"## Цель\n…"}' \
  http://127.0.0.1:4310/api/projects/1/tasks
```

Основные пути: `GET/POST /api/projects`, `PATCH /api/projects/:id`, `GET/POST /api/projects/:pid/tasks`,
`GET/PATCH /api/projects/:pid/tasks/:id`, `GET .../tasks/:id/file` (markdown), `POST .../tasks/:id/{note,hold,resume,answer,archive,start,return}` (`answer`: `{"option":1}` или `{"text":"…"}`),
`POST /api/projects/:pid/plans/quick-task`, `POST /api/projects/:pid/plans/:id/approve`, `POST /api/projects/:pid/runners`.
Уведомления: `GET /api/notifications?unread=1&limit=50&before=<id>`, `GET /api/notifications/unread-count`,
`POST /api/notifications/:id/read`, `POST /api/notifications/read-all`, `GET/PUT /api/notifications/settings`.
Telegram: `PUT /api/notifications/telegram {token}`, `POST /api/notifications/telegram/pair`,
`POST /api/notifications/telegram/test`, `DELETE /api/notifications/telegram`; состояние — поле `telegram` в `GET /api/notifications/settings`.
Схемы тел — в `app/shared/src/requests.ts`, `project.ts`, `plan.ts`, `kb.ts`, `notifications.ts`.

## Уведомления в Telegram

Бот присылает уведомления (какие виды — по флагу `telegram` в правилах, тихие часы соблюдаются), а на вопрос агента
можно ответить прямо в чате: ответ (reply) на сообщение с вопросом записывается в журнал задачи от `owner` и снимает её с паузы.
Команда `/status` — кто работает и что ждёт. Сообщения из других чатов бот не замечает.

Кнопки под сообщениями (inline-клавиатура, нажатия приходят в том же опросе `getUpdates` как `callback_query`):
- вопрос `sheber ask` с вариантами — по кнопке на вариант (`1. …`, `2. …`); нажатие = `POST …/tasks/:id/answer {option}`:
  в журнал пишется «владелец: <вариант>», задача снимается с паузы. Свой текст по-прежнему можно прислать ответом (reply);
- «Готово к приёмке» у закрытой, но не влитой задачи — `[★5 · Влить]`, `[★4 · Влить]` и `[На паузу]`. «Влить» ставит
  задачу в очередь слияния (как `POST …/merge {id}`) и после удачного влития пишет оценку владельца с этими звёздами;
  «На паузу» ставит паузу от владельца. Кнопки «Влить» есть, только если сервис подключил к каналу очередь слияния.

После нажатия бот отвечает всплывающей подсказкой и дописывает итог в сообщение, убирая кнопки. Повторное или
устаревшее нажатие ничего не меняет.

1. Создайте бота у [@BotFather](https://t.me/BotFather) (`/newbot`) и сохраните его токен в sheberhana:
   ```bash
   curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     -d '{"token":"123456:ABC…"}' http://127.0.0.1:4310/api/notifications/telegram
   ```
   Сервис проверит токен (`getMe`) и запишет его в `~/.sheberhana/telegram-token` с правами `0600`; в ответах API и логах токена нет.
2. Получите код привязки: `POST /api/notifications/telegram/pair` вернёт `code` и ссылку `link`. Откройте ссылку
   или напишите боту `/start <код>` — код действует 10 минут и срабатывает один раз.
3. Проверьте связь: `POST /api/notifications/telegram/test` — в чат придёт пробное сообщение.

Отключить — `DELETE /api/notifications/telegram` (файл токена удаляется, привязка сбрасывается). Входящие сообщения
сервис забирает длинным опросом (`getUpdates`), вебхук не нужен. Ссылки в сообщениях ведут на `SHEBERHANA_SITE_URL`
(по умолчанию `http://127.0.0.1:4311`).
