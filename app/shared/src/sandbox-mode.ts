// Режим песочницы исполнителей и проверки (SPR-62, версия 1 «Граница»): legacy — прежний профиль (всё, кроме секретов);
// strict — запись только по списку, ключи и база доски закрыты для чтения. Включается владельцем после живой пробы.
import { z } from "zod";

export const SandboxModeSchema = z.enum(["legacy", "strict"]);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

/** Режим по умолчанию: строгий включается только явно, после живой пробы `node app/scripts/sandbox-probe.ts`. */
export const DEFAULT_SANDBOX_MODE: SandboxMode = "legacy";

/** Тело PUT /api/sandbox-mode (и прежний ответ GET/PUT). */
export const SandboxModeViewSchema = z.object({ mode: SandboxModeSchema }).strict();
export type SandboxModeView = z.infer<typeof SandboxModeViewSchema>;

/**
 * Файл долгого токена Claude (`<SHEBERHANA_HOME>/claude-oauth-token`) для строгого режима: годен ли, причина отказа, дата
 * файла. Самого токена здесь нет никогда.
 */
export const ClaudeTokenStatusSchema = z
  .object({ ok: z.boolean(), reason: z.string().optional(), set_at: z.string().optional() })
  .strict();
export type ClaudeTokenStatus = z.infer<typeof ClaudeTokenStatusSchema>;

/** Ответ GET /api/sandbox-mode: режим и (необязательно) состояние файла токена. */
export const SandboxModeStateSchema = SandboxModeViewSchema.extend({ claude_token: ClaudeTokenStatusSchema.optional() });
export type SandboxModeState = z.infer<typeof SandboxModeStateSchema>;
