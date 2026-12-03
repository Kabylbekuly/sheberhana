import type { DatabaseSync } from "node:sqlite";
import { FEED_NOISE_KINDS, FeedKindSchema, FeedPageSchema, TaskEventKindSchema } from "@sheberhana/shared";
import type { FeedItem, FeedKind, FeedPage, FeedQuery, FeedRun } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { eventKind } from "../core/event-kind.ts";

// Лента решений по всем проектам: журнал задач, начало и конец запусков, остановки по потолку расхода.
// Один SQL UNION ALL на страницу; порядок — время (новые сначала), источник, id (больше — раньше в ленте).

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

// Источник строки; число задаёт порядок внутри одной секунды.
const SRC = { event: 0, runFinished: 1, runStarted: 2, exit: 3 } as const;
const PREFIX: Record<number, string> = { 0: "e", 1: "rf", 2: "rs", 3: "x" };

const TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const EVENT_KINDS = new Set<string>(TaskEventKindSchema.options);
const KIND_FN = "sheber_feed_event_kind";

interface Cursor {
  time: string;
  src: number;
  id: number;
}

function badCursor(): BoardError {
  return new BoardError("bad_request", "Неверный курсор ленты");
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.time, c.src, c.id])).toString("base64url");
}

function decodeCursor(s: string): Cursor {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw badCursor();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    throw badCursor();
  }
  if (!Array.isArray(v) || v.length !== 3) throw badCursor();
  const [time, src, id] = v as unknown[];
  if (typeof time !== "string" || !TIME_RE.test(time)) throw badCursor();
  if (typeof src !== "number" || !Number.isInteger(src) || PREFIX[src] === undefined) throw badCursor();
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0) throw badCursor();
  return { time, src, id };
}

// Строки части с источником src, идущие строго после курсора в порядке ленты.
function beforeCond(timeExpr: string, idExpr: string, src: number, c: Cursor, params: SqlValue[]): string {
  if (src < c.src) {
    params.push(c.time);
    return `${timeExpr} < ?`;
  }
  if (src > c.src) {
    params.push(c.time);
    return `${timeExpr} <= ?`;
  }
  params.push(c.time, c.time, c.id);
  return `(${timeExpr} < ? OR (${timeExpr} = ? AND ${idExpr} < ?))`;
}

interface Part {
  sql: string;
  params: SqlValue[];
}

function part(
  src: number,
  select: string,
  from: string,
  conds: string[],
  params: SqlValue[],
  timeExpr: string,
  idExpr: string,
  cursor: Cursor | undefined,
  limit: number,
): Part {
  const all = [...conds];
  if (cursor) all.push(beforeCond(timeExpr, idExpr, src, cursor, params));
  params.push(limit);
  return {
    sql: `SELECT * FROM (SELECT ${src} AS src, ${select} FROM ${from} WHERE ${all.join(" AND ")}
      ORDER BY ${timeExpr} DESC, ${idExpr} DESC LIMIT ?)`,
    params,
  };
}

const RUN_COLS = `r.role AS run_role, r.engine AS run_engine, r.model AS run_model`;
const NO_RUN = `NULL AS run_role, NULL AS run_engine, NULL AS run_model, NULL AS run_status, NULL AS run_seconds,
  NULL AS cost_usd, NULL AS tokens`;

export function listFeed(db: DatabaseSync, query: FeedQuery): FeedPage {
  const limit = query.limit;
  const cursor = query.before !== undefined ? decodeCursor(query.before) : undefined;
  let kinds = query.kind !== undefined && query.kind.length > 0 ? new Set<FeedKind>(query.kind) : undefined;
  // important=1: без служебных видов; без явного kind — все виды ленты, кроме них и usage (он и так скрыт).
  if (query.important === true) {
    const base = kinds ?? new Set<FeedKind>(FeedKindSchema.options.filter((k) => k !== "usage"));
    for (const k of FEED_NOISE_KINDS) base.delete(k);
    kinds = base;
  }
  const want = (k: FeedKind) => (kinds ? kinds.has(k) : true);
  const take = limit + 1;

  const parts: Part[] = [];
  const common = (alias: string, whoExpr: string, params: SqlValue[]): string[] => {
    const conds = ["p.archived = 0"];
    if (query.project !== undefined) {
      conds.push(`${alias}.project_id = ?`);
      params.push(query.project);
    }
    if (query.agent !== undefined) {
      conds.push(`${whoExpr} = ?`);
      params.push(query.agent);
    }
    return conds;
  };

  // Журнал задач. Пустой kind (старые строки) — разбор текста, как eventKind.
  const eventKinds = kinds ? [...kinds].filter((k) => EVENT_KINDS.has(k)) : null;
  if (eventKinds === null || eventKinds.length > 0) {
    const params: SqlValue[] = [];
    const conds = common("e", "e.who", params);
    const kindExpr = `CASE WHEN e.kind = '' THEN ${KIND_FN}(e.text, e.who) ELSE e.kind END`;
    if (eventKinds === null) {
      conds.push(`${kindExpr} != 'usage'`);
    } else {
      conds.push(`${kindExpr} IN (${eventKinds.map(() => "?").join(", ")})`);
      params.push(...eventKinds);
    }
    parts.push(
      part(
        SRC.event,
        `e.id AS id, e.time || ':00' AS time, e.project_id AS project_id, p.name AS project_name, e.task_id AS task_id,
         t.title AS task_title, e.who AS who, e.text AS text, ${kindExpr} AS kind, ${NO_RUN}`,
        `task_events e JOIN projects p ON p.id = e.project_id
         LEFT JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id`,
        conds,
        params,
        "(e.time || ':00')",
        "e.id",
        cursor,
        take,
      ),
    );
  }

  const runFrom = `runs r JOIN projects p ON p.id = r.project_id
    LEFT JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id`;

  if (want("run_finished")) {
    const params: SqlValue[] = [];
    const conds = ["r.finished IS NOT NULL", ...common("r", "r.agent", params)];
    parts.push(
      part(
        SRC.runFinished,
        `r.id AS id, r.finished AS time, r.project_id AS project_id, p.name AS project_name, r.task_id AS task_id,
         t.title AS task_title, r.agent AS who, r.status AS text, 'run_finished' AS kind, ${RUN_COLS},
         r.status AS run_status, r.seconds AS run_seconds, u.cost_usd AS cost_usd,
         u.input + u.output + u.cache_read + u.cache_write AS tokens`,
        `${runFrom} LEFT JOIN usage u ON u.run_id = r.id`,
        conds,
        params,
        "r.finished",
        "r.id",
        cursor,
        take,
      ),
    );
  }

  if (want("run_started")) {
    const params: SqlValue[] = [];
    const conds = common("r", "r.agent", params);
    parts.push(
      part(
        SRC.runStarted,
        `r.id AS id, r.started AS time, r.project_id AS project_id, p.name AS project_name, r.task_id AS task_id,
         t.title AS task_title, r.agent AS who,
         'запуск: ' || r.role || ' ' || r.engine || COALESCE(' ' || r.model, '') AS text, 'run_started' AS kind,
         ${RUN_COLS}, NULL AS run_status, NULL AS run_seconds, NULL AS cost_usd, NULL AS tokens`,
        runFrom,
        conds,
        params,
        "r.started",
        "r.id",
        cursor,
        take,
      ),
    );
  }

  if (want("budget_stop")) {
    const params: SqlValue[] = [];
    const conds = ["x.kind = 'budget'", ...common("x", "x.name", params)];
    parts.push(
      part(
        SRC.exit,
        `x.id AS id, x.time AS time, x.project_id AS project_id, p.name AS project_name, NULL AS task_id,
         NULL AS task_title, x.name AS who, x.reason AS text, 'budget_stop' AS kind, ${NO_RUN}`,
        "runner_exits x JOIN projects p ON p.id = x.project_id",
        conds,
        params,
        "x.time",
        "x.id",
        cursor,
        take,
      ),
    );
  }

  if (parts.length === 0) return FeedPageSchema.parse({ items: [], next_before: null });

  db.function(KIND_FN, { deterministic: true }, (text, who) => eventKind(String(text), String(who)));
  const sql = `${parts.map((p) => p.sql).join("\nUNION ALL\n")}\nORDER BY time DESC, src, id DESC LIMIT ?`;
  const params = [...parts.flatMap((p) => p.params), take];
  const rows = db.prepare(sql).all(...params) as Row[];

  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const items = page.map(toItem);
  const last = page[page.length - 1];
  const next_before = more && last ? encodeCursor({ time: String(last.time), src: Number(last.src), id: Number(last.id) }) : null;
  return FeedPageSchema.parse({ items, next_before });
}

function toItem(row: Row): FeedItem {
  const src = Number(row.src);
  const item: FeedItem = {
    id: `${PREFIX[src]}:${Number(row.id)}`,
    kind: row.kind as FeedKind,
    time: String(row.time),
    project_id: Number(row.project_id),
    project_name: String(row.project_name),
    task_id: row.task_id === null ? null : String(row.task_id),
    task_title: row.task_title === null ? null : String(row.task_title),
    who: String(row.who),
    text: String(row.text),
  };
  if (src === SRC.runStarted || src === SRC.runFinished) {
    const run: FeedRun = { id: Number(row.id), role: row.run_role as FeedRun["role"], engine: String(row.run_engine) };
    if (row.run_model !== null) run.model = String(row.run_model);
    if (src === SRC.runFinished) {
      run.status = String(row.run_status);
      run.seconds = Number(row.run_seconds);
      if (row.cost_usd !== null) run.cost_usd = Number(row.cost_usd);
      if (row.tokens !== null) run.tokens = Number(row.tokens);
    }
    item.run = run;
  }
  return item;
}
