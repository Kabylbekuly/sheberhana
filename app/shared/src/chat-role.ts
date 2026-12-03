// Роли в чате проекта (SPR-60, этап 3 docs/REBUILD-PLAN.md «Роли и критика»): какие роли добавлены в чат,
// на какой модели отвечает каждая (глобальная таблица «роль → модель» и замена в конкретном чате), критика ролей.
// Модель роли — пара engine/model, а не агент: все роли на Claude (решение владельца 03.12.2026).
import { z } from "zod";
import { RoleKeySchema } from "./role.ts";

/** Наибольшее число ролей в одном чате: «Критика ролей» зовёт их все. */
export const CHAT_ROLES_MAX = 4;
/** Движок, на котором отвечают роли чата. */
export const ROLE_MODEL_ENGINE = "claude";
/** Модель роли, если в таблице «роль → модель» строки нет. */
export const ROLE_MODEL_DEFAULT = "claude-sonnet-5-5";

const Id = z.number().int().positive();
const ModelIdSchema = z.string().trim().min(1).max(200);

/** Строка таблицы «роль → модель». model_name — короткое имя модели (Opus, Sonnet…). */
export const RoleModelSchema = z.object({
  role_key: RoleKeySchema,
  title: z.string().min(1),
  engine: z.string().min(1),
  model: z.string().min(1),
  model_name: z.string().min(1),
});
export type RoleModel = z.infer<typeof RoleModelSchema>;

/** PUT /api/role-models/:key — модель из каталога `models` с engine = claude. */
export const SetRoleModelSchema = z.object({ model: ModelIdSchema });
export type SetRoleModel = z.infer<typeof SetRoleModelSchema>;

/** Роль в чате. source: chat — модель заменена в этом чате, default — из таблицы «роль → модель». */
export const ChatRoleSchema = z.object({
  chat_id: Id,
  role_key: RoleKeySchema,
  title: z.string().min(1),
  short_title: z.string().min(1),
  engine: z.string().min(1),
  model: z.string().min(1),
  model_name: z.string().min(1),
  source: z.enum(["chat", "default"]),
});
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const AddChatRoleSchema = z.object({ role_key: RoleKeySchema });
export type AddChatRole = z.infer<typeof AddChatRoleSchema>;

/** Замена модели роли в чате; null — вернуть модель из таблицы «роль → модель». */
export const UpdateChatRoleSchema = z.object({ model: ModelIdSchema.nullable() });
export type UpdateChatRole = z.infer<typeof UpdateChatRoleSchema>;

/** «Критика ролей»: без roles — все роли чата. */
export const StartCritiqueSchema = z.object({
  roles: z.array(RoleKeySchema).min(1).max(CHAT_ROLES_MAX).optional(),
});
export type StartCritique = z.infer<typeof StartCritiqueSchema>;

/** Какие роли чата сейчас отвечают; run_id — запуск роли, null — ещё не начат. */
export const ChatCritiqueStateSchema = z.object({
  chat_id: Id,
  running: z
    .array(z.object({ role_key: RoleKeySchema, run_id: Id.nullable() }))
    .max(CHAT_ROLES_MAX),
});
export type ChatCritiqueState = z.infer<typeof ChatCritiqueStateSchema>;

/** Короткое название роли — часть до « / »: «Маркетинг / Growth» → «Маркетинг». */
export function roleShortTitle(title: string): string {
  const t = title.trim();
  const i = t.indexOf(" / ");
  const short = (i >= 0 ? t.slice(0, i) : t).trim();
  return short === "" ? t : short;
}

const MODEL_LABELS: readonly (readonly [string, string])[] = [
  ["opus", "Opus"],
  ["fable", "Fable"],
  ["sonnet", "Sonnet"],
  ["haiku", "Haiku"],
];

/** Короткое имя модели Claude: claude-opus-5-5 → «Opus»; незнакомая модель — её id. */
export function chatModelLabel(modelId: string): string {
  const id = modelId.toLowerCase();
  for (const [part, label] of MODEL_LABELS) if (id.includes(part)) return label;
  return modelId;
}

const WORD_CHAR = /[\p{L}\p{N}_-]/u;

/**
 * Ключи ролей, упомянутых в тексте: `@ключ` или `@короткое название` без учёта регистра
 * (`@architect`, `@архитектор`, `@маркетинг`). Без повторов, в порядке первого упоминания;
 * неизвестные упоминания и `@` внутри слова (почта) пропускаются. Из нескольких подходящих имён берётся самое длинное.
 */
export function parseRoleMentions(text: string, roles: readonly { key: string; title: string }[]): string[] {
  const names: { name: string; key: string }[] = [];
  for (const r of roles) {
    names.push({ name: r.key.toLowerCase(), key: r.key });
    const short = roleShortTitle(r.title).toLowerCase();
    if (short !== "") names.push({ name: short, key: r.key });
  }
  names.sort((a, b) => b.name.length - a.name.length);
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (let i = lower.indexOf("@"); i >= 0; i = lower.indexOf("@", i + 1)) {
    const prev = i > 0 ? lower[i - 1]! : "";
    if (prev !== "" && WORD_CHAR.test(prev)) continue;
    const rest = lower.slice(i + 1);
    const hit = names.find((n) => {
      if (!rest.startsWith(n.name)) return false;
      const next = rest[n.name.length];
      return next === undefined || !WORD_CHAR.test(next);
    });
    if (hit && !out.includes(hit.key)) out.push(hit.key);
  }
  return out;
}
