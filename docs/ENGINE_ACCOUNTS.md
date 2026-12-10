# Аккаунты движков (Claude, Codex)

По умолчанию у каждого движка один вход (аккаунт `default`): ничего переносить и перелогинивать не нужно.
Дополнительные аккаунты владелец добавляет вручную. Сервис конфиг только читает; вход выполняет владелец, секреты в репозиторий не попадают.

## Конфиг `~/.sheberhana/accounts.json`

Файл читает сервис (рядом с `token`, права 0600). Нет файла — работает только `default`. Порядок массива — порядок выбора после `default`.

```json
[
  { "engine": "claude", "id": "work", "label": "Рабочий Claude", "enabled": true },
  { "engine": "codex",  "id": "work", "label": "Рабочий Codex",  "enabled": true }
]
```

- `engine` — `claude` или `codex`; `id` — строчная латиница, цифры, `-`, `_` (до 32 символов), не `default`; пара `engine`+`id` уникальна.
- Неверный конфиг или неизвестный `id` — отказ запуска с ошибкой; сервис не правит конфиг и не подменяет аккаунт на `default`.

## Папки

| Аккаунт | Состояние | Вход |
|---|---|---|
| Claude `default` | `~/.sheberhana/claude-home` | `~/.sheberhana/claude-oauth-token` |
| Claude `<id>` | `~/.sheberhana/accounts/claude/<id>/state` | `~/.sheberhana/accounts/claude/<id>/claude-oauth-token` |
| Codex `default` | `~/.sheberhana/codex-home` (в домашней папке владельца) | `codex-home/auth.json` |
| Codex `<id>` | `~/.sheberhana/accounts/codex/<id>/state` | `state/auth.json` |

Конфиг, токены и `auth.json` закрыты агентам песочницей (включая цели ссылок); агенту открывается только вход его аккаунта Codex.

## Вход Claude (аккаунт `work`)

```
mkdir -p -m 700 ~/.sheberhana/accounts/claude/work/state
claude setup-token          # скопируйте токен
umask 077
pbpaste > ~/.sheberhana/accounts/claude/work/claude-oauth-token
chmod 600 ~/.sheberhana/accounts/claude/work/claude-oauth-token
```

Не вставляйте токен в командную строку: он попадёт в историю оболочки.

## Вход Codex (аккаунт `work`)

```
mkdir -p -m 700 ~/.sheberhana/accounts/codex/work/state
CODEX_HOME=~/.sheberhana/accounts/codex/work/state codex login
```

## Применение

Изменения подхватываются после штатного `sheberhana restart` при пустой очереди; исполнитель службу не перезапускает.
