import fs from "node:fs";
import { COMPLEXITY_LABEL, COMPLEXITY_ORDER } from "@sheberhana/shared";
import type { Complexity, ComplexityEstimate, ComplexityEstimateRequest } from "@sheberhana/shared";

// Модель Jev (TypeSafe AI, https://docs.typesafe.ai): быстрые ограниченные решения вместо текста.
// На вход — состояние (текст или JSON) и именованные вопросы: noul (да/нет), choice (выбор), score (шкала);
// на выход — ответы с вероятностями. Нет ключа, ошибка сети или неуверенный ответ — null:
// каждое место, где спрашивают Jev, тогда ведёт себя как без него.

const API_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";
const DEFAULT_TIMEOUT_MS = 5000;
/** Ниже этой уверенности ответу Jev не верим. */
export const JEV_MIN_CONFIDENCE = 0.5;
/** Длинный текст в состоянии обрезается: для решений хватает начала (лимит модели — 64k токенов на запрос). */
export const JEV_TEXT_MAX = 12000;

export type JevQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities?: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities?: Record<string, number> };

export interface JevOptions {
  /** Файл с ключом API (`<SHEBERHANA_HOME>/typesafe-key`). Читается при каждом вызове: ключ можно положить без перезапуска. */
  keyFile: string;
  /** Модель, по умолчанию `jev-latest`. */
  model?: string;
  timeoutMs?: number;
  /** Для тестов. */
  fetch?: typeof fetch;
  /** Сбой запроса — в лог сервиса; вызывающий при этом ведёт себя как без Jev. */
  onError?: (message: string, err: unknown) => void;
}

export interface JevClient {
  /** Ответы по именам вопросов или null (нет ключа, сбой, ответ не той формы). Никогда не бросает. */
  ask(state: unknown, questions: Record<string, JevQuestion>): Promise<Record<string, JevAnswer> | null>;
}

/** Оценка сложности Jev или null — «не знаю, бери формулу». Никогда не бросает. */
export type JevEstimator = (req: ComplexityEstimateRequest) => Promise<ComplexityEstimate | null>;

function readKey(file: string): string | null {
  try {
    const key = fs.readFileSync(file, "utf8").trim();
    return key === "" ? null : key;
  } catch {
    return null;
  }
}

/** Обрезка длинного текста для состояния. */
export function clip(text: string, max = JEV_TEXT_MAX): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function answerOk(q: JevQuestion, a: unknown): a is JevAnswer {
  if (!a || typeof a !== "object") return false;
  const x = a as Record<string, unknown>;
  if (x.type !== q.type) return false;
  if (q.type === "noul") return typeof x.noul === "number";
  if (q.type === "choice") return typeof x.choice === "string" && x.choice in q.criteria && typeof x.confidence === "number";
  return typeof x.score === "number" && typeof x.confidence === "number";
}

export function createJevClient(o: JevOptions): JevClient {
  const doFetch = o.fetch ?? fetch;
  const model = o.model ?? DEFAULT_MODEL;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async ask(state, questions) {
      const key = readKey(o.keyFile);
      if (!key) return null;
      try {
        const res = await doFetch(API_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model, state, questions }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          o.onError?.(`Jev: ответ ${res.status}`, text.slice(0, 300));
          return null;
        }
        const data = (await res.json()) as { answers?: Record<string, unknown> };
        const out: Record<string, JevAnswer> = {};
        for (const [name, q] of Object.entries(questions)) {
          const a = data.answers?.[name];
          if (!answerOk(q, a)) {
            o.onError?.("Jev: неожиданный ответ", JSON.stringify(data).slice(0, 300));
            return null;
          }
          out[name] = a;
        }
        return out;
      } catch (err) {
        o.onError?.("Jev: запрос не прошёл", err);
        return null;
      }
    },
  };
}

/** Уверенный выбор или null. */
export function confidentChoice(a: JevAnswer | undefined, min = JEV_MIN_CONFIDENCE): { choice: string; confidence: number } | null {
  if (!a || a.type !== "choice" || a.confidence < min) return null;
  return { choice: a.choice, confidence: a.confidence };
}

/** Уверенное «да» (true), уверенное «нет» (false) или null, если вероятность между порогами. */
export function confidentYes(a: JevAnswer | undefined, min = JEV_MIN_CONFIDENCE): boolean | null {
  if (!a || a.type !== "noul") return null;
  const hi = Math.max(min, 1 - min);
  if (a.noul >= hi) return true;
  if (a.noul <= 1 - hi) return false;
  return null;
}

/** Процент для текста журнала: 0.873 → «87%». */
export function pct(p: number): string {
  return `${Math.round(p * 100)}%`;
}

// ---- оценка сложности задачи ----

const COMPLEXITY_CRITERIA: Record<Complexity, string> = {
  easy: "Механическая точечная правка: переименование, опечатки, тексты, переводы, конфиг, удаление мусора; 1–2 файла, ошибиться трудно.",
  normal: "Обычная задача: несколько файлов, понятная логика, без изменений схемы данных, ядра или общих типов.",
  hard: "Рискованная задача: архитектура, схема БД и миграции, безопасность, конкурентность и гонки, транзакции, ядро или общие типы, много файлов и зависимостей.",
};

const COMPLEXITY_INSTRUCTIONS =
  "Оцени сложность задачи для ИИ-агента, который будет писать код: не объём работы, а насколько легко ошибиться и насколько дорого исправлять ошибку.";

function complexityState(i: ComplexityEstimateRequest): Record<string, unknown> {
  const body = (i.body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
  return {
    title: i.title,
    body: clip(body),
    scope: (i.scope ?? []).filter((p) => p.trim() !== "" && p.trim() !== "-"),
    depends_on: i.depends_on ?? [],
  };
}

function isComplexity(v: string): v is Complexity {
  return (COMPLEXITY_ORDER as readonly string[]).includes(v);
}

export function createJevEstimator(o: JevClient | (JevOptions & { minConfidence?: number })): JevEstimator {
  const client = "ask" in o ? o : createJevClient(o);
  const min = "ask" in o ? JEV_MIN_CONFIDENCE : (o.minConfidence ?? JEV_MIN_CONFIDENCE);
  return async (i) => {
    const answers = await client.ask(complexityState(i), {
      complexity: { type: "choice", instructions: COMPLEXITY_INSTRUCTIONS, criteria: COMPLEXITY_CRITERIA },
    });
    const c = confidentChoice(answers?.complexity, min);
    if (!c || !isComplexity(c.choice)) return null;
    return { level: c.choice, reason: `${COMPLEXITY_LABEL[c.choice]}: оценка Jev, уверенность ${pct(c.confidence)}`, source: "jev" };
  };
}
