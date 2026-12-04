import { chatModelLabel, roleShortTitle } from "@sheberhana/shared";
import type { Agent, ChatMessage } from "@sheberhana/shared";

import { t } from "@/i18n";

export interface ChatAuthorInfo {
  kind: "owner" | "agent" | "role" | "system";
  /** Имя автора (владелец — «Вы», агент — имя агента, роль — название или `role_key`). */
  name: string;
  /** Модель ответа (если известна). */
  model?: string;
  /** Готовая подпись: «Вы», «lead · opus», «Архитектор · GPT». */
  label: string;
}

/** Извлекает числовой id агента из строки вида `agent:<id>`. */
export function parseAgentAuthor(author: string): number | null {
  const m = /^agent:([1-9]\d*)$/.exec(author);
  return m ? Number(m[1]) : null;
}

/**
 * Подпись автора сообщения чата:
 * - `owner` → «Вы»;
 * - `system` → «Система»;
 * - с `role_key` → «<роль> · <модель>»: короткое название роли (`roleShortTitle` названия из `roleLabels`, иначе ключ)
 *   и короткое имя модели (`chatModelLabel`: claude-opus-5-5 → Opus);
 * - `agent:<id>` → «<имя агента> · <модель>».
 */
export function formatAuthor(
  message: Pick<ChatMessage, "author" | "role_key" | "model">,
  agents: readonly Agent[] = [],
  roleLabels?: Readonly<Record<string, string>>,
): ChatAuthorInfo {
  if (message.author === "owner") {
    return { kind: "owner", name: t("Вы"), label: t("Вы") };
  }
  if (message.author === "system") {
    return { kind: "system", name: t("Система"), label: t("Система") };
  }

  const agentId = parseAgentAuthor(message.author);
  const agent = agentId !== null ? agents.find((a) => a.id === agentId) : undefined;
  const model = message.model?.trim() || agent?.model?.trim() || undefined;

  const roleKey = message.role_key?.trim() || "";
  if (roleKey) {
    // ключ роли — из данных: только собственные поля карты, не прототип (`constructor`, `__proto__`)
    const title = roleLabels && Object.hasOwn(roleLabels, roleKey) ? roleLabels[roleKey]?.trim() : "";
    const name = title ? roleShortTitle(title) : roleKey;
    const short = model ? chatModelLabel(model) : undefined;
    return {
      kind: "role",
      name,
      ...(short ? { model: short } : {}),
      label: short ? `${name} · ${short}` : name,
    };
  }

  const name = agent?.name ?? message.author;
  return {
    kind: "agent",
    name,
    ...(model ? { model } : {}),
    label: model ? `${name} · ${model}` : name,
  };
}

/** Подпись агента в выборе модели: «имя · движок модель» (без хвостового пробела, если модель не задана). */
export function formatAgentOption(agent: Pick<Agent, "name" | "engine" | "model" | "archived_at">): string {
  const model = agent.model?.trim();
  const base = model ? `${agent.name} · ${agent.engine} ${model}` : `${agent.name} · ${agent.engine}`;
  return agent.archived_at ? `${base} ${t("(в архиве)")}` : base;
}
