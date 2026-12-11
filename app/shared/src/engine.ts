import { z } from "zod";
import { DateTimeSecSchema, UsageFieldsSchema } from "./run.ts";

/** Окно лимита движка из потока: доля использования 0..1 и время сброса (местное «YYYY-MM-DD HH:MM:SS»). */
export const LimitWindowSchema = z.object({
  window: z.string(),
  utilization: z.number().min(0),
  resets_at: DateTimeSecSchema,
});
export type LimitWindow = z.infer<typeof LimitWindowSchema>;

export const EngineEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("step"), tool: z.string().optional(), text: z.string(), key: z.string().optional() }),
  z.object({ type: z.literal("text"), text: z.string() }),
  UsageFieldsSchema.extend({ type: z.literal("usage") }),
  z.object({ type: z.literal("end"), exit_code: z.number().int().nullable(), error: z.string().optional() }),
]);
export type EngineEvent = z.infer<typeof EngineEventSchema>;

const ENGINE_PROVIDERS: Record<string, string> = {
  claude: "anthropic",
  "claude-api": "anthropic",
  gemini: "google",
  codex: "openai",
  antigravity: "google",
};

export function engineProvider(engine: string): string {
  return Object.hasOwn(ENGINE_PROVIDERS, engine) ? ENGINE_PROVIDERS[engine]! : engine;
}

/** Движки, которые запускают модели каталога со способом подключения `api_key`. */
export const API_KEY_ENGINES = ["claude-api"] as const;

/**
 * Можно ли запускать модель со способом подключения `connection` на движке `engine`.
 * Правило в обе стороны: `api_key` — только на движках из `API_KEY_ENGINES`, а на них — только `api_key`
 * (модель подписки не должна уйти в платный расход по ключу).
 * Возвращает `null`, если можно, или текст отказа для ответа API и проверок.
 */
export function connectionAllowed(
  connection: "cli" | "api_key",
  engine: string,
  modelId?: string,
): string | null {
  const keyEngine = (API_KEY_ENGINES as readonly string[]).includes(engine);
  if (connection !== "api_key") {
    if (!keyEngine) return null;
    return modelId
      ? `модель ${modelId} — по подписке: на движке ${engine} (по ключу API) не запускается`
      : `модель — по подписке: на движке ${engine} (по ключу API) не запускается`;
  }
  if (keyEngine) return null;
  const engines = API_KEY_ENGINES.join(", ");
  return modelId
    ? `модель ${modelId} — по ключу API: только на движке ${engines}`
    : `модель — по ключу API: только на движке ${engines}`;
}

export const EngineInfoSchema = z.object({
  name: z.string(),
  installed: z.boolean(),
  version: z.string().optional(),
  message: z.string().optional(),
  /** Минимальная требуемая версия CLI, устарел ли установленный, команда обновления. */
  required_version: z.string().optional(),
  outdated: z.boolean().optional(),
  update_command: z.string().optional(),
});
export type EngineInfo = z.infer<typeof EngineInfoSchema>;

export const EnginePingSchema = z.object({ model: z.string().optional() });
export type EnginePing = z.infer<typeof EnginePingSchema>;

export const EnginePingResultSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  message: z.string(),
  seconds: z.number().int().min(0),
  model: z.string().optional(),
  usage: UsageFieldsSchema.optional(),
});
export type EnginePingResult = z.infer<typeof EnginePingResultSchema>;

export const EngineCliUpdateResultSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  message: z.string(),
  version: z.string().optional(),
});
export type EngineCliUpdateResult = z.infer<typeof EngineCliUpdateResultSchema>;
