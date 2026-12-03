import { z } from "zod";

export const AgentRoleSchema = z.enum(["lead", "worker", "reviewer"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentLevelSchema = z.enum(["junior", "middle", "senior"]);
export type AgentLevel = z.infer<typeof AgentLevelSchema>;

// Уровень — пометка и подсказка для выбора; на права роли и выбор модели по сложности задачи не влияет.
export const LEVEL_LABELS: Record<AgentLevel, string> = {
  junior: "джун",
  middle: "мидл",
  senior: "сеньор",
};

export const LEVEL_DESCRIPTIONS: Record<AgentLevel, string> = {
  junior: "простые и механические задачи, делает ровно написанное; дешёвая модель и малый потолок расхода",
  middle: "обычные задачи с тестами, самостоятельно доводит до конца; средняя модель",
  senior: "сложные и рискованные задачи: архитектура, схема базы, несколько модулей; сильная модель",
};

export const AgentSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  role: AgentRoleSchema,
  engine: z.string(),
  model: z.string().optional(),
  instruction: z.string().optional(),
  allowed_commands: z.array(z.string()),
  budget_usd: z.number().positive().optional(),
  budget_tokens: z.number().int().positive().optional(),
  level: AgentLevelSchema.optional(),
  // роль команды (таблица roles); пусто — агент без роли, как до схемы v2
  role_id: z.number().int().positive().optional(),
  // когда агента убрали в архив («ГГГГ-ММ-ДД ЧЧ:ММ:СС»); нет поля — агент действующий
  archived_at: z.string().optional(),
});
export type Agent= z.infer<typeof AgentSchema>;

export const AgentNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/);

export const AgentCommandSchema = z
  .string()
  .trim()
  .min(1)
  .refine((v) => !/[;&|`$<>()\n\r]/.test(v), { message: "в команде нельзя символы оболочки" });

const Instruction = z.string().max(4000);
const Commands = z.array(AgentCommandSchema).max(50);
const BudgetUsd = z.number().positive();
const BudgetTokens = z.number().int().positive();

const RoleId = z.number().int().positive();

// С role_id вид прав `role` берётся из роли (явный и несовпадающий отклоняет сервис),
// а имя без модели не вывести — тогда оно обязательно. Без роли name и role обязательны, как раньше.
export const CreateAgentSchema = z
  .object({
    name: AgentNameSchema.optional(),
    role: AgentRoleSchema.optional(),
    engine: z.string().min(1),
    model: z.string().optional(),
    instruction: Instruction.optional(),
    allowed_commands: Commands.default([]),
    budget_usd: BudgetUsd.optional(),
    budget_tokens: BudgetTokens.optional(),
    level: AgentLevelSchema.optional(),
    role_id: RoleId.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.role_id === undefined && v.role === undefined) {
      ctx.addIssue({ code: "custom", path: ["role"], message: "нужен вид прав role или роль role_id" });
    }
    if (v.name === undefined && (v.role_id === undefined || !v.model)) {
      ctx.addIssue({ code: "custom", path: ["name"], message: "имя можно не задавать только при роли и модели" });
    }
  });
export type CreateAgent = z.infer<typeof CreateAgentSchema>;

export const UpdateAgentSchema = z
  .object({
    role: AgentRoleSchema.optional(),
    engine: z.string().min(1).optional(),
    model: z.string().nullable().optional(),
    instruction: Instruction.nullable().optional(),
    allowed_commands: Commands.optional(),
    budget_usd: BudgetUsd.nullable().optional(),
    budget_tokens: BudgetTokens.nullable().optional(),
    level: AgentLevelSchema.nullable().optional(),
    role_id: RoleId.nullable().optional(),
  })
  .strict();
export type UpdateAgent = z.infer<typeof UpdateAgentSchema>;

export type RoleRights = {
  label: string;
  edit: boolean;
  commands: boolean;
  decide: boolean;
  create_tasks: boolean;
  launch: boolean;
  text: string;
};

export const ROLE_RIGHTS: Record<AgentRole, RoleRights> = {
  worker: {
    label: "исполнитель",
    edit: true,
    commands: true,
    decide: false,
    create_tasks: false,
    launch: true,
    text: "берёт задачи, правит код в своей ветке, запускает git, команды проекта и свои; закрывает задачу и ставит на паузу",
  },
  reviewer: {
    label: "проверяющий",
    edit: false,
    commands: false,
    decide: true,
    create_tasks: false,
    launch: true,
    text: "читает код и изменения, выносит решение: одобрить или вернуть; правок и команд проекта нет",
  },
  lead: {
    label: "lead",
    edit: false,
    commands: false,
    decide: false,
    create_tasks: true,
    launch: false,
    text: "заводит задачи; запуск lead из приложения появится на этапе 5",
  },
};
