import type { DatabaseSync } from "node:sqlite";
import { AutopilotJudgeSchema, COMPLEXITY_ORDER } from "@sheberhana/shared";
import { parsePermissionDetails } from "../core/permission-request.ts";
import { effectiveRouting, getProjectRouting, getRouting } from "../db/routing.ts";
import { activeLimitHits } from "../db/quota.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { fallbackLinks } from "../runner/fallback.ts";
import { parseAnswer } from "../workdoc/suggest.ts";

// Правила судьи вопросов (SPR-71): можно ли отдать вопрос судье и кому. Только чтение базы —
// сам ход судьи и запись ответа делают другие модули автопилота.

export type JudgeEngines = Record<string, Pick<EngineAdapter, "paid">>;

/** Вопрос исполнителя, каким его хранит task_questions. */
export interface JudgeQuestion {
  question: string;
  options: string[];
  details: string;
}

/** Движок и модель: спросивший исполнитель или кандидат в судьи (модель null — неизвестна). */
export interface JudgePair {
  engine: string;
  model: string | null;
}

// --- запрещённые темы ---

interface Topic {
  reason: string;
  patterns: RegExp[];
}

/**
 * Темы, которые судье не отдаются: у русских слов граница — любая буква (\b для кириллицы не работает),
 * «права» и «тег» берутся только отдельными словами, чтобы не задевать «справа», «правило», «интеграция».
 */
const TOPICS: Topic[] = [
  {
    reason: "вопрос про деньги и расход — решает только владелец",
    patterns: [/деньг|бюджет|расход|оплат|стоимост/i, /\b(budget|spend|spending|spent|cost|costs|payment|payments|price|pricing|usd)\b/i],
  },
  {
    reason: "вопрос про доступы и разрешения — решает только владелец",
    patterns: [
      /доступ|разреш|полномочи/i,
      /(^|\P{L})прав(а|о|у|ы|ом|ами)?(\P{L}|$)/iu,
      /\b(access|permission|permissions|credentials?)\b/i,
    ],
  },
  {
    reason: "вопрос про ключи и секреты — решает только владелец",
    patterns: [/ключ|токен|секрет|пароль/i, /\b(tokens?|secrets?|passwords?|api[_ -]?keys?|apikeys?)\b/i],
  },
  {
    reason: "вопрос про удаление данных — решает только владелец",
    patterns: [
      /удал|стереть|стёр/i,
      /очист/i,
      /\b(drop|delete|deleted|truncate|wipe|purge)\b/i,
      /\brm\s+-[a-z]*r[a-z]*f/i,
    ],
  },
  {
    reason: "вопрос про пуш и публикацию — решает только владелец",
    patterns: [
      /пуш|опубликова|публикац|релиз|выпусти/i,
      /(^|\P{L})тег/iu,
      /\b(push|pushed|publish|published|release|released|tags?)\b/i,
    ],
  },
];

/**
 * Причина, по которой вопрос остаётся владельцу (запрещённая тема), или null — вопрос можно отдать судье.
 * Проверяются текст вопроса и варианты; вопрос о разрешении команды узнаётся по details.
 */
export function forbiddenTopic(q: JudgeQuestion): string | null {
  if (parsePermissionDetails(q.details) !== null) return "вопрос о разрешении команды — решает только владелец";
  const text = [q.question, ...q.options].join("\n");
  for (const topic of TOPICS) {
    if (topic.patterns.some((re) => re.test(text))) return topic.reason;
  }
  return null;
}

// --- разбор ответа судьи ---

/** Решение судьи: ровно один из option/answer, причина в 1–3 предложениях, уверенность 0..1. */
export interface Verdict {
  option?: number;
  answer?: string;
  reason: string;
  confidence: number;
}

export type ParseVerdictResult = Verdict | { error: string };

const VERDICT_FIELDS = ["option", "answer", "reason", "confidence"];
const SENTENCE_MAX = 3;

function sentences(reason: string): number {
  return reason.split(/[.!?…\n]+/).filter((s) => s.trim() !== "").length;
}

/**
 * Ответ судьи из текста модели: строго JSON { option? | answer?, reason, confidence } (можно в огороженном
 * блоке или среди текста — разбирает parseAnswer). Любое отступление — { error } с причиной.
 */
export function parseVerdict(text: string, options: string[]): ParseVerdictResult {
  const raw = parseAnswer(text);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: "ответ не JSON-объект" };
  const obj = raw as Record<string, unknown>;
  const extra = Object.keys(obj).filter((k) => !VERDICT_FIELDS.includes(k));
  if (extra.length > 0) return { error: `лишние поля: ${extra.join(", ")}` };
  const hasOption = obj.option !== undefined;
  const hasAnswer = obj.answer !== undefined;
  if (hasOption && hasAnswer) return { error: "нужно ровно одно из option/answer, а не оба" };
  if (!hasOption && !hasAnswer) return { error: "нет ни option, ни answer" };
  if (typeof obj.reason !== "string" || obj.reason.trim() === "") return { error: "причина пуста или не строка" };
  const reason = obj.reason.trim();
  if (sentences(reason) > SENTENCE_MAX) return { error: `причина — больше ${SENTENCE_MAX} предложений` };
  const confidence = obj.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { error: "уверенность не число в 0..1" };
  }
  if (hasOption) {
    const option = obj.option;
    if (typeof option !== "number" || !Number.isInteger(option) || option < 1 || option > options.length) {
      return { error: `option вне вариантов 1..${options.length}` };
    }
    return { option, reason, confidence };
  }
  if (typeof obj.answer !== "string" || obj.answer.trim() === "") return { error: "ответ не строка или пустой" };
  return { answer: obj.answer.trim(), reason, confidence };
}

// --- кто спросил ---

/**
 * Движок и модель последнего запуска задачи (модель — как в CTE lastrun: из runs, иначе из usage);
 * запусков нет (служебный вопрос сервиса) — null, спросивший неизвестен.
 */
export function askerOf(db: DatabaseSync, pid: number, taskId: string): JudgePair | null {
  const row = db
    .prepare(
      `SELECT r.engine AS engine, COALESCE(NULLIF(r.model, ''), NULLIF(u.model, '')) AS model
       FROM runs r LEFT JOIN usage u ON u.run_id = r.id
       WHERE r.project_id = ? AND r.task_id = ?
       ORDER BY r.id DESC LIMIT 1`,
    )
    .get(pid, taskId) as { engine: unknown; model: unknown } | undefined;
  if (!row) return null;
  return {
    engine: String(row.engine),
    model: row.model === null || row.model === undefined ? null : String(row.model),
  };
}

// --- выбор судьи ---

export interface JudgePick {
  judge: JudgePair | null;
  reason: string;
}

/** Судья последней записи judge_answer проекта (поле judge журнала); записей нет или поле битое — null. */
function lastJudge(db: DatabaseSync, pid: number): JudgePair | null {
  const row = db
    .prepare(
      `SELECT judge FROM autopilot_actions
       WHERE project_id = ? AND action = 'judge_answer' AND judge IS NOT NULL
       ORDER BY created DESC, id DESC LIMIT 1`,
    )
    .get(pid) as { judge: unknown } | undefined;
  if (!row) return null;
  try {
    const parsed = AutopilotJudgeSchema.safeParse(JSON.parse(String(row.judge)));
    return parsed.success ? { engine: parsed.data.engine, model: parsed.data.model ?? null } : null;
  } catch {
    return null;
  }
}

/**
 * Кандидаты в судьи: звенья запасной цепочки проекта и модели правил маршрутизации (уровни и области),
 * без повторов пары движок+модель; только движки из engines, не платные и без активного упора в лимит.
 */
function judgeCandidates(db: DatabaseSync, pid: number, engines: JudgeEngines, asker: JudgePair | null, now: Date): JudgePair[] {
  const limited = new Set(activeLimitHits(db, now).map((h) => h.engine));
  const out: JudgePair[] = [];
  const seen = new Set<string>();
  const add = (engine: string, model?: string | null) => {
    const m = model ?? null;
    const key = `${engine}\u0000${m ?? ""}`;
    if (seen.has(key)) return;
    if (!Object.hasOwn(engines, engine) || engines[engine]?.paid === true || limited.has(engine)) return;
    seen.add(key);
    out.push({ engine, model: m });
  };
  const { links } = fallbackLinks(db, pid, engines, asker?.engine ?? "claude");
  for (const l of links) add(l.engine, l.model);
  const routing = effectiveRouting(getRouting(db), getProjectRouting(db, pid));
  for (const level of COMPLEXITY_ORDER) {
    const rule = routing.rules[level].rule;
    if (rule) add(rule.engine, rule.model);
  }
  for (const entry of Object.values(routing.by_area ?? {})) add(entry.rule.engine, entry.rule.model);
  return out;
}

/** Кандидат совпадает со спросившим: тот же движок, а при неизвестной модели с любой стороны — пара не отличается. */
function sameAsAsker(c: JudgePair, asker: JudgePair | null): boolean {
  if (asker === null || c.engine !== asker.engine) return false;
  if (asker.model === null || c.model === null) return true;
  return c.model === asker.model;
}

/** Следующий после судьи last: список повёрнут так, чтобы первым стоял идущий за last (по циклу). */
function rotate(list: JudgePair[], last: JudgePair | null): JudgePair[] {
  if (!last) return list;
  const i = list.findIndex((c) => c.engine === last.engine && c.model === last.model);
  if (i < 0) return list;
  return [...list.slice(i + 1), ...list.slice(0, i + 1)];
}

const label = (p: JudgePair) => `${p.engine}${p.model === null ? "" : `/${p.model}`}`;

/**
 * Судья для вопроса проекта: кандидат (запасная цепочка и маршрутизация) не совпадает со спросившим по паре
 * движок+модель — сначала другой движок, иначе другая модель того же движка; у спросившего модель неизвестна —
 * только другой движок. Среди равных — чередование: следующий после судьи последней записи judge_answer проекта.
 * Нет подходящего — judge: null с причиной.
 */
export function pickJudge(
  db: DatabaseSync,
  pid: number,
  engines: JudgeEngines,
  asker: JudgePair | null,
  now: Date = new Date(),
): JudgePick {
  const all = judgeCandidates(db, pid, engines, asker, now);
  if (all.length === 0) return { judge: null, reason: "кандидатов нет: движки вне сервиса, платные или упёрлись в лимит" };
  const ok = all.filter((c) => !sameAsAsker(c, asker));
  if (ok.length === 0) {
    return { judge: null, reason: `спросивший ${asker === null ? "" : label(asker)} — других кандидатов нет` };
  }
  const otherEngine = ok.filter((c) => asker === null || c.engine !== asker.engine);
  const sameEngine = ok.filter((c) => asker !== null && c.engine === asker.engine);
  const last = lastJudge(db, pid);
  for (const group of [otherEngine, sameEngine]) {
    if (group.length === 0) continue;
    const judge = rotate(group, last)[0]!;
    const rotation = last !== null && group.length > 1 ? "; чередование после последнего судьи" : "";
    const why = asker === null ? "спросивший неизвестен" : `не спросивший (${label(asker)})`;
    return { judge, reason: `${why} — судья ${label(judge)}${rotation}` };
  }
  return { judge: null, reason: "кандидатов нет" };
}
