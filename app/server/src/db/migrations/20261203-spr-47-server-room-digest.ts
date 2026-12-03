// Сводки чата команды по расписанию (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47-SERVER-ROOM_DIGEST).
// room_digest_settings — расписание сводок комнаты в формате cron автоматизаций (5 полей, местное время сервиса):
// owner_cron — утро владельцу, group_cron — неделя в группу Telegram. Строки нет — расписание по умолчанию
// (rooms/digest-settings.ts); пустая строка — сводка выключена.
// room_digest_runs — отметка о сводке за минуту расписания slot: sent — отправлена, skipped — пропущена
// (сервис опоздал больше чем на час). Запись делается до отправки: после перезапуска та же сводка не уходит второй раз.
// Время — YYYY-MM-DD HH:MM:SS, местное, как nowSecond().
export const sql = `CREATE TABLE room_digest_settings (
  room_id INTEGER PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  owner_cron TEXT NOT NULL,
  group_cron TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE TABLE room_digest_runs (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'group')),
  slot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'skipped')),
  at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  UNIQUE (room_id, kind, slot)
);
CREATE INDEX room_digest_runs_last ON room_digest_runs (room_id, kind, slot DESC);`;
