import crypto from "node:crypto";
import type { AuditActor, ServerEvent } from "@sheberhana/shared";
import type { ResolvedAudit } from "./audit-routes.ts";

// Таблица действий маршрутов и разбор HTTP-запроса живут в audit-routes.ts; реэкспорт сохраняет прежний вход.
export {
  isAuditSkippedRoute,
  isRunnerSpawnRoute,
  resolveRouteAudit,
  type ResolvedAudit,
  type RouteAuditInput,
} from "./audit-routes.ts";

/** Поля записи audit_log, входящие в каноничный JSON для вычисления SHA-256. */
export interface AuditHashRecord {
  at: string;
  actor: string;
  action: string;
  target: string;
  project_id: number | null;
  details: Record<string, unknown>;
}

/** Явные уточнения записи аудита, которые маршрут может прикрепить к запросу. */
export interface AuditMetaOverride {
  action?: string;
  actor?: AuditActor;
  target?: string;
  project_id?: number | null;
  details?: Record<string, unknown>;
}

const requestMeta = new WeakMap<object, AuditMetaOverride>();

/** Прикрепляет уточнённые поля аудита к текущему запросу Fastify. */
export function setAuditMeta(req: object, meta: AuditMetaOverride): void {
  const prev = requestMeta.get(req);
  requestMeta.set(req, prev ? { ...prev, ...meta } : { ...meta });
}

export function getAuditMeta(req: object): AuditMetaOverride | undefined {
  return requestMeta.get(req);
}

/** Каноничный JSON: ключи объектов отсортированы, undefined в объектах пропускается, как в JSON.stringify. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "string":
      return JSON.stringify(value);
    case "bigint":
      return JSON.stringify(value.toString());
    case "undefined":
    case "function":
    case "symbol":
      return "null";
    case "object": {
      if (value instanceof Date) return JSON.stringify(value.toJSON());
      if (Array.isArray(value)) {
        const parts = value.map((item) =>
          item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : canonicalJson(item),
        );
        return `[${parts.join(",")}]`;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const entries: string[] = [];
      for (const k of keys) {
        const v = obj[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        entries.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
      }
      return `{${entries.join(",")}}`;
    }
    default:
      return "null";
  }
}

/** SHA-256 цепочки: `sha256(prev_hash + каноничный JSON записи)`. */
export function computeAuditHash(prevHash: string, record: AuditHashRecord): string {
  const payload = canonicalJson({
    at: record.at,
    actor: record.actor,
    action: record.action,
    target: record.target,
    project_id: record.project_id,
    details: record.details,
  });
  return crypto.createHash("sha256").update(prevHash + payload, "utf8").digest("hex");
}

// Ключи, которые никогда не попадают в details (секреты, заголовки, содержимое файлов и тексты сообщений).
const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|authorization|cookie|api[-_]?key|private[-_]?key|credential|bearer|pair[-_]?code|key[-_]?file)/i;
const DROPPED_CONTENT_KEYS = new Set(["body", "content", "buffer", "file", "data", "text", "instruction", "message"]);
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const TG_TOKEN_RE = /\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g;

const MAX_DEPTH = 6;
const MAX_KEYS = 50;
const MAX_ARRAY = 50;
const MAX_STRING = 300;

/** Вырезает известные секреты, Bearer-токены и токены ботов Telegram из строки. */
export function scrubSecretText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 6) out = out.split(s).join("[REDACTED]");
  }
  out = out.replace(BEARER_RE, "Bearer [REDACTED]");
  out = out.replace(TG_TOKEN_RE, "[REDACTED]");
  if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING - 1)}…`;
  return out;
}

/** Собирает секреты из заголовков запроса и токена сервиса, чтобы они не могли попасть в details. */
export function extractSecretsFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  serverToken?: string,
): string[] {
  const out = new Set<string>();
  if (serverToken && serverToken.length >= 6) out.add(serverToken);
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    const vals = Array.isArray(rawVal) ? rawVal : rawVal !== undefined ? [rawVal] : [];
    for (const v of vals) {
      if (key === "authorization") {
        const trimmed = v.trim();
        if (trimmed.length >= 6) out.add(trimmed);
        const match = /^bearer\s+(.+)$/i.exec(trimmed);
        if (match && match[1]!.trim().length >= 6) out.add(match[1]!.trim());
      } else if (key === "cookie") {
        for (const part of v.split(";")) {
          const eq = part.indexOf("=");
          if (eq < 0) continue;
          const cv = part.slice(eq + 1).trim();
          if (cv.length >= 6) out.add(cv);
        }
      } else if (SENSITIVE_KEY_RE.test(key)) {
        const trimmed = v.trim();
        if (trimmed.length >= 6) out.add(trimmed);
      }
    }
  }
  return [...out];
}

function sanitizeValue(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return scrubSecretText(value, secrets);
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (const item of value.slice(0, MAX_ARRAY)) {
      const clean = sanitizeValue(item, secrets, depth + 1);
      if (clean !== undefined) arr.push(clean);
    }
    return arr;
  }
  if (typeof value === "object") {
    const obj: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_KEYS) break;
      if (SENSITIVE_KEY_RE.test(k) || DROPPED_CONTENT_KEYS.has(k.toLowerCase())) continue;
      const clean = sanitizeValue(v, secrets, depth + 1);
      if (clean !== undefined) {
        obj[k] = clean;
        count++;
      }
    }
    return obj;
  }
  return undefined;
}

/** Очищает details перед записью в audit_log: без токенов, буферов, содержимого файлов и длинных текстов. */
export function sanitizeAuditDetails(raw: unknown, opts: { secrets?: readonly string[] } = {}): Record<string, unknown> {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return {};
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return {};
  const cleaned = sanitizeValue(raw, opts.secrets ?? [], 0);
  if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)) {
    return cleaned as Record<string, unknown>;
  }
  return {};
}

const SYSTEM_WHOS = new Set(["", "sheber", "system", "merge", "lenses", "orchestrator", "autopilot"]);

/** Приводит подпись исполнителя из журнала доски к формату AuditActor. */
export function actorFromWho(who: string | undefined | null): AuditActor {
  const s = (who ?? "").trim();
  if (s === "owner") return "owner";
  if (s === "mcp") return "mcp";
  if (/^user:[1-9]\d*$/.test(s)) return s as AuditActor;
  if (SYSTEM_WHOS.has(s)) return "system";
  if (s.startsWith("agent:") && s.length > "agent:".length) return s as AuditActor;
  if (s.startsWith("automation:") && s.length > "automation:".length) return s as AuditActor;
  return `agent:${s}` as AuditActor;
}

/**
 * Превращает фоновое событие шины (без HTTP-запроса: воркеры, автослияние, Telegram) в запись аудита.
 * Тексты сообщений (включая ответы из Telegram) в details не попадают.
 */
export function mapBusEventToAudit(e: ServerEvent): ResolvedAudit | null {
  if (e.type !== "task.event") return null;
  const kind = e.event.kind;
  if (!kind) return null;

  const project_id = e.project_id > 0 ? e.project_id : null;
  const target = e.task_id;

  switch (kind) {
    case "take":
      return { actor: actorFromWho(e.event.who), action: "task.take", target, project_id, details: { kind } };
    case "done":
    case "to_review":
      return { actor: actorFromWho(e.event.who), action: "task.done", target, project_id, details: { kind } };
    case "hold":
      return { actor: actorFromWho(e.event.who), action: "task.hold", target, project_id, details: { kind } };
    case "hold_auto":
      return { actor: "system", action: "task.hold", target, project_id, details: { kind } };
    case "resume":
      return {
        actor: e.event.who === "lead" ? "owner" : actorFromWho(e.event.who),
        action: "task.resume",
        target,
        project_id,
        details: { kind },
      };
    case "release":
      return { actor: actorFromWho(e.event.who), action: "task.release", target, project_id, details: { kind } };
    case "review_take":
      return { actor: actorFromWho(e.event.who), action: "task.review_take", target, project_id, details: { kind } };
    case "approve":
      return { actor: actorFromWho(e.event.who), action: "task.approve", target, project_id, details: { kind } };
    case "reject":
      return { actor: actorFromWho(e.event.who), action: "task.reject", target, project_id, details: { kind } };
    case "merged":
      return { actor: "system", action: "task.merge", target, project_id, details: { kind } };
    case "bounced":
      return { actor: "system", action: "task.bounce", target, project_id, details: { kind } };
    default:
      return null;
  }
}
