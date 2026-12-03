import type { DatabaseSync } from "node:sqlite";
import { csvRow, topicCode } from "@sheberhana/shared";
import { loadMetricsData, workSeconds } from "./metrics-load.ts";
import { nameOf, spansOf } from "./metrics-people.ts";
import { activeIn, resolvePeriod, topicCosts } from "./metrics.ts";
import type { MetricsOptions } from "./metrics.ts";
import type { ReminderSettings } from "./reminders-time.ts";
import { isFinalStatus } from "./status.ts";

// Выгрузка тем периода для таблицы (GET …/room/metrics.csv): строка на тему, жившую в периоде.
// UTF-8 с BOM (иначе Excel читает кириллицу как cp1251), разделитель — запятая, строки — CRLF, поля по RFC 4180.
// Время по статусам — за всю жизнь темы до сейчас, в рабочих часах комнаты, «статус ч:мм:сс; …»; заголовок колонки
// называет эти часы. Открыта/закрыта — календарные моменты. Цена — за всё время, только владельцу.

export const CSV_HEADER = ["код", "вид", "заголовок", "статус", "автор", "открыта", "закрыта", "рабочее время по статусам", "попытки", "цена $"];
const TIMES_COL = CSV_HEADER.indexOf("рабочее время по статусам");

const DAY_NAMES = ["", "пн", "вт", "ср", "чт", "пт", "сб", "вс"];

/** «пн–пт 9–19», «пн, ср, пт 8–20», «пн–вс 0–24»: рабочие дни и часы комнаты. */
export function workHoursText(s: Pick<ReminderSettings, "work_start" | "work_end" | "work_days">): string {
  const days = [...new Set(s.work_days)].map(Number).sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
    if (j - i >= 2) parts.push(`${DAY_NAMES[days[i]!]}–${DAY_NAMES[days[j]!]}`);
    else for (let k = i; k <= j; k++) parts.push(DAY_NAMES[days[k]!]!);
    i = j + 1;
  }
  return `${parts.join(", ")} ${s.work_start}–${s.work_end}`;
}

/** Заголовок выгрузки: колонка времени называет рабочие часы, по которым считали. */
export function csvHeader(s: Pick<ReminderSettings, "work_start" | "work_end" | "work_days">): string[] {
  return CSV_HEADER.map((h, i) => (i === TIMES_COL ? `${h} (${workHoursText(s)})` : h));
}

/** Секунды → ч:мм:сс (часы без ограничения). */
export function hms(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export function roomMetricsCsv(db: DatabaseSync, room: { id: number; project_id: number }, opts: MetricsOptions): string {
  const p = resolvePeriod(opts.query ?? {}, opts.now);
  const data = loadMetricsData(db, room.id, room.project_id, p.prev.from);
  const costs = topicCosts(data);
  let out = `﻿${csvRow(csvHeader(data.hours))}`;
  for (const t of data.topics.filter((x) => activeIn(x, p.cur))) {
    const times = new Map<string, number>();
    for (const span of spansOf(data, t)) {
      if (isFinalStatus(t.kind, span.status)) continue;
      times.set(span.status, (times.get(span.status) ?? 0) + workSeconds(data, span.start, span.end ?? p.now));
    }
    out += csvRow([
      topicCode(t),
      t.kind,
      t.title,
      t.status,
      nameOf(data, t.author),
      t.created,
      t.closed,
      [...times].map(([s, sec]) => `${s} ${hms(sec)}`).join("; "),
      t.attempts,
      opts.withCost ? (Math.round((costs.get(t.id) ?? 0) * 1e4) / 1e4).toFixed(4) : null,
    ]);
  }
  return out;
}
