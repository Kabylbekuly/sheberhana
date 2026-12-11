import type { DatabaseSync } from "node:sqlite";
import { CLOSED_PLAN_SQL } from "../kb/plan-questions.ts";

// Запросы и разбор строк для «Ждёт меня» (overview/attention.ts): SQL по видам пунктов и мелкие разборщики.

// Значимое событие: для задачи в hold — последняя пауза, для new/work — последнее событие без note/usage.
// Строка без вида (kind = '') тоже кандидат: её вид определяется по тексту — eventKind.
// Для пауз ещё: вопрос sheber ask (task_questions), blocks — сколько задач new/draft ждут её прямо или через цепочку
// depends_on (рекурсия по рёбрам «зависимость → ждущая задача», UNION отсекает повторы и циклы),
// последний запуск по задаче — движок и модель для пункта stalled.
export const TASKS_SQL = `
WITH RECURSIVE ev AS (
  SELECT e.project_id, e.task_id, e.time, e.who, e.text, e.kind,
    ROW_NUMBER() OVER (PARTITION BY e.project_id, e.task_id ORDER BY e.id DESC) AS rn
  FROM task_events e
  JOIN tasks t ON t.project_id = e.project_id AND t.id = e.task_id
  JOIN projects p ON p.id = t.project_id AND p.archived = 0
  WHERE (?1 IS NULL OR t.project_id = ?1) AND (
    (t.status = 'hold' AND (e.kind IN ('hold', 'hold_owner', 'hold_auto') OR (e.kind = '' AND instr(e.text, 'HOLD: ') = 1)))
    OR (t.status IN ('new', 'work') AND e.kind NOT IN ('note', 'usage'))
  )
),
edges AS (
  SELECT w.project_id, CAST(j.value AS TEXT) AS dep, w.id
  FROM tasks w, json_each(CASE WHEN json_valid(w.depends_on) THEN w.depends_on ELSE '[]' END) j
  WHERE w.status IN ('new', 'draft') AND (?1 IS NULL OR w.project_id = ?1)
),
reach(project_id, root, id) AS (
  SELECT project_id, dep, id FROM edges
  UNION
  SELECT r.project_id, r.root, e.id FROM reach r JOIN edges e ON e.project_id = r.project_id AND e.dep = r.id
),
blocked AS (
  SELECT project_id, root, COUNT(*) AS n FROM reach WHERE id <> root GROUP BY project_id, root
),
lastrun AS (
  SELECT r.project_id, r.task_id, r.engine, COALESCE(NULLIF(r.model, ''), NULLIF(u.model, '')) AS model,
    ROW_NUMBER() OVER (PARTITION BY r.project_id, r.task_id ORDER BY r.id DESC) AS rn
  FROM runs r
  JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id AND t.status = 'hold'
  LEFT JOIN usage u ON u.run_id = r.id
  WHERE (?1 IS NULL OR r.project_id = ?1)
)
SELECT t.project_id, p.name AS project_name, p.path AS project_path, t.id, t.title, t.status, t.owner, t.reviewer, t.hold_reason, t.updated,
  p.merge_mode, t.pr_ready,
  ev.time AS ev_time, ev.who AS ev_who, ev.text AS ev_text, ev.kind AS ev_kind,
  q.question AS q_question, q.options AS q_options, q.details AS q_details,
  COALESCE(b.n, 0) AS blocks, lr.engine AS run_engine, lr.model AS run_model
FROM tasks t
JOIN projects p ON p.id = t.project_id AND p.archived = 0
LEFT JOIN ev ON ev.project_id = t.project_id AND ev.task_id = t.id AND ev.rn = 1
LEFT JOIN task_questions q ON t.status = 'hold' AND q.project_id = t.project_id AND q.task_id = t.id
LEFT JOIN blocked b ON t.status = 'hold' AND b.project_id = t.project_id AND b.root = t.id
LEFT JOIN lastrun lr ON lr.project_id = t.project_id AND lr.task_id = t.id AND lr.rn = 1
WHERE (?1 IS NULL OR t.project_id = ?1) AND (
  t.status IN ('hold', 'new', 'work')
  OR (t.status = 'done' AND (t.merged IS NULL OR t.merged = '') AND p.auto_merge = 0)
  OR (t.status = 'review' AND (t.reviewer IS NULL OR t.reviewer = ''))
)`;

export const EXITS_SQL = `
WITH last AS (
  SELECT x.project_id, x.name, x.time, x.kind, x.reason,
    ROW_NUMBER() OVER (PARTITION BY x.project_id, x.name ORDER BY x.id DESC) AS rn
  FROM runner_exits x
  JOIN projects p ON p.id = x.project_id AND p.archived = 0
  WHERE (?1 IS NULL OR x.project_id = ?1)
)
SELECT last.project_id, p.name AS project_name, last.name, last.time, last.reason
FROM last JOIN projects p ON p.id = last.project_id
WHERE last.rn = 1 AND last.kind = 'budget'`;

// Планы, ждущие решения: готовые и упавшие (без архивных идей); число задач плана — подзапросом, без N+1.
export const PLANS_SQL = `
SELECT pl.id, pl.project_id, p.name AS project_name, pl.goal, pl.status, pl.error, pl.updated,
  (SELECT COUNT(*) FROM tasks t WHERE t.plan_id = pl.id) AS task_count
FROM plans pl
JOIN projects p ON p.id = pl.project_id AND p.archived = 0
WHERE pl.status IN ('ready', 'failed') AND (?1 IS NULL OR pl.project_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM idea_archives ia WHERE ia.idea_key = ('plan:' || pl.id))
  AND (pl.status <> 'failed' OR NOT EXISTS (
    SELECT 1 FROM plans nx WHERE nx.project_id = pl.project_id AND nx.id > pl.id AND TRIM(nx.goal) = TRIM(pl.goal)))`;

// Открытые вопросы владельцу из базы знаний.
export const KB_QUESTIONS_SQL = `
SELECT q.id, q.project_id, p.name AS project_name, q.text, q.asked_by, q.created, q.plan_id
FROM kb_questions q
JOIN projects p ON p.id = q.project_id AND p.archived = 0
WHERE q.status = 'open' AND (?1 IS NULL OR q.project_id = ?1)
  AND (q.plan_id IS NULL OR NOT EXISTS (SELECT 1 FROM plans p WHERE p.id = q.plan_id AND p.project_id = q.project_id AND ${CLOSED_PLAN_SQL}))`;

// Запросы внешних ИИ (ключ MCP в режиме ask), ждущие «Разрешить» / «Отклонить». Без проекта (create_project) —
// project_id 0 и пустое имя проекта; в списке по проекту такие не показываются. Истёкшие (старше 72 ч или проект в
// архиве) не показываются, даже пока проход expireMcpRequests их не пометил; запрос без проекта истекает только по возрасту.
// Время created — локальное «ГГГГ-ММ-ДД ЧЧ:ММ:СС», как datetime('now','localtime').
const MCP_LIVE_SQL = `r.status = 'pending' AND r.created >= datetime('now', 'localtime', '-72 hours') AND COALESCE(p.archived, 0) = 0`;

export const MCP_REQUESTS_SQL = `
SELECT r.id, r.key_name, r.tool, r.args, r.project_id, r.created, p.name AS project_name
FROM mcp_requests r
LEFT JOIN projects p ON p.id = r.project_id
WHERE ${MCP_LIVE_SQL} AND (?1 IS NULL OR r.project_id = ?1)`;

/** Проход истечения: pending старше 72 ч или с архивным проектом → rejected с пометкой «истёк». Возвращает число запросов. */
export function expireMcpRequests(db: DatabaseSync): number {
  const res = db
    .prepare(
      `UPDATE mcp_requests AS r
       SET status = 'rejected', result = 'истёк', decided = datetime('now', 'localtime')
       WHERE r.status = 'pending' AND (
         r.created < datetime('now', 'localtime', '-72 hours')
         OR EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.archived <> 0))`,
    )
    .run();
  return Number(res.changes);
}

const GOAL_MAX = 120;

/** Инструмент и аргументы кроме project_id; команды нельзя обрезать перед подтверждением. */
export function mcpCallText(tool: string, args: string): string {
  let a: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(args);
    if (v && typeof v === "object" && !Array.isArray(v)) a = v as Record<string, unknown>;
  } catch {
    // старая или испорченная строка — без аргументов
  }
  const parts = Object.entries(a)
    .filter(([k]) => k !== "project_id")
    .map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.length === 0 ? tool : `${tool} (${parts.join(", ")})`;
}

export function clip(s: string): string {
  const t = s.trim();
  return t.length > GOAL_MAX ? t.slice(0, GOAL_MAX) : t;
}

// Выключенные сервисом с причиной: правила автоматизаций (src = 'automation', id правила) и автопилот проекта
// (src = 'autopilot', id = NULL; выключен предохранителем — предел действий в час). Владелец выключил сам — причина
// пустая, пункта нет; включение очищает причину — пункт пропадает. Один запрос на оба источника: число выборок
// «Ждёт меня» не растёт (тест «без N+1»).
export const AUTOMATIONS_OFF_SQL = `
SELECT * FROM (
  SELECT 'automation' AS src, a.id, a.project_id, a.disabled_reason, a.updated, p.name AS project_name
  FROM automations a JOIN projects p ON p.id = a.project_id
  WHERE a.enabled = 0 AND a.disabled_reason <> '' AND p.archived = 0 AND (?1 IS NULL OR a.project_id = ?1)
  UNION ALL
  SELECT 'autopilot' AS src, NULL AS id, ap.project_id, ap.disabled_reason, ap.updated, p.name AS project_name
  FROM project_autopilot ap JOIN projects p ON p.id = ap.project_id
  WHERE ap.enabled = 0 AND ap.disabled_reason <> '' AND p.archived = 0 AND (?1 IS NULL OR ap.project_id = ?1)
  UNION ALL
  -- предохранитель очереди (src = 'fuse', runner/fuse.ts): в disabled_reason — JSON {cause, reason, tasks}, tasks — строкой
  -- (испорченный список не должен ронять весь запрос)
  SELECT 'fuse' AS src, NULL AS id, f.project_id, json_object('cause', f.cause, 'reason', f.reason, 'tasks', f.tasks) AS disabled_reason,
    f.tripped AS updated, p.name AS project_name
  FROM project_fuse f JOIN projects p ON p.id = f.project_id
  WHERE p.archived = 0 AND (?1 IS NULL OR f.project_id = ?1)
  UNION ALL
  -- состояние копий базы (src = 'backup'): в disabled_reason — JSON записи, в updated — её ключ; без проекта
  SELECT 'backup' AS src, NULL AS id, 0 AS project_id, s.value AS disabled_reason, s.key AS updated, '' AS project_name
  FROM settings s
  WHERE s.key IN ('backup_local_last', 'backup_local_last_ok', 'backup_offsite_last')
)
ORDER BY src, id, project_id`;

// Время журнала и задач — до минуты; в ответе нужны секунды.
export function sec(time: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time) ? `${time}:00` : time;
}

export function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

// Технические паузы сервиса по сбою исполнителя (тексты — из runner/worker.ts; фразы там не меняются).
// Не сбой: «повышать некуда», лимит возвратов проверки, возвраты владельца — это решения, вид hold.
const STALL_RE = [/завершился, не закрыв задачу/, /завершился, не вынеся решения/, /^не удалось создать worktree/, /^проверить нельзя/, /^движок .+ не запустился \(код/];

export function isStall(reason: string): boolean {
  return STALL_RE.some((re) => re.test(reason));
}

/** Вопрос старой паузы: последнее предложение с «?» или «нужно»/«разрешить»; не нашлось — null. */
export function guessQuestion(text: string): string | null {
  const parts = text
    .split(/\n+|(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  for (let i = parts.length - 1; i >= 0; i--) {
    const s = parts[i]!;
    if (s.includes("?") || /нужно|разрешить/i.test(s)) return s;
  }
  return null;
}

export function parseOptions(v: unknown): string[] {
  try {
    const a: unknown = JSON.parse(str(v) || "[]");
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}
