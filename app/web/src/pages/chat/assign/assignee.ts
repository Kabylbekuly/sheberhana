import type { MemberRole, RoomMemberView } from "@sheberhana/shared";
import { t } from "@/i18n";
import type { SplitAssignee, SplitItem } from "../../../api/room-assign.ts";
import { ROLE_LABEL } from "../labels.ts";

// Исполнитель пункта раскладки одной строкой для списка: `agent:<id>`, `user:<id>`, `name:<имя>`, `role:<роль>`;
// пусто — «на усмотрение сервиса» (у ИИ — агент по области, у человека — не назначена).

export type Option = { value: string; label: string };

export function encodeAssignee(a: SplitAssignee): string {
  if (a.agent_id !== undefined) return `agent:${a.agent_id}`;
  if (a.user_id !== undefined) return `user:${a.user_id}`;
  if (a.name !== undefined) return `name:${a.name}`;
  if (a.role !== undefined) return `role:${a.role}`;
  return "";
}

export function decodeAssignee(v: string): SplitAssignee {
  const i = v.indexOf(":");
  if (i < 0) return {};
  const kind = v.slice(0, i);
  const rest = v.slice(i + 1);
  if (kind === "agent") return { agent_id: Number(rest) };
  if (kind === "user") return { user_id: Number(rest) };
  if (kind === "name") return { name: rest };
  if (kind === "role") return { role: rest as MemberRole };
  return {};
}

/** Подходит ли исполнитель виду пункта: агента человеку и человека ИИ-задаче не назначить. */
export function fitsKind(a: SplitAssignee, kind: SplitItem["kind"]): boolean {
  if (kind === "ai") return a.user_id === undefined && a.name === undefined;
  return a.agent_id === undefined;
}

const ROLES: MemberRole[] = ["dev", "tester", "analyst", "techlead", "lead", "moderator"];

/**
 * Варианты исполнителя для вида пункта: ИИ — агенты комнаты и роли; человек — участники проекта (people),
 * люди комнаты по имени (если их нет среди people) и роли.
 */
export function assigneeOptions(
  kind: SplitItem["kind"],
  members: readonly RoomMemberView[],
  people: readonly { user_id: number; name: string }[],
): Option[] {
  const roles = ROLES.map((r) => ({ value: `role:${r}`, label: t("роль: {role} (сначала дежурный)", { role: ROLE_LABEL[r] }) }));
  if (kind === "ai") {
    const seen = new Set<number>();
    const agents: Option[] = [];
    for (const m of members) {
      if (m.kind !== "agent" || m.agent_id === null || seen.has(m.agent_id)) continue;
      seen.add(m.agent_id);
      agents.push({ value: `agent:${m.agent_id}`, label: `${m.agent_name ?? t("Агент {id}", { id: m.agent_id })} · ${ROLE_LABEL[m.role]}` });
    }
    return [{ value: "", label: t("агент по области задачи") }, ...agents, ...roles];
  }
  const names = new Set(people.map((p) => p.name));
  const humans: Option[] = [];
  for (const m of members) {
    if (m.kind !== "human" || m.role === "owner" || !m.name || names.has(m.name)) continue;
    names.add(m.name);
    humans.push({ value: `name:${m.name}`, label: `${m.name} · ${ROLE_LABEL[m.role]}` });
  }
  return [
    { value: "", label: t("не назначена") },
    ...people.map((p) => ({ value: `user:${p.user_id}`, label: p.name })),
    ...humans,
    ...roles,
  ];
}

/** Подпись значения, которого нет среди вариантов (предложил техлид, а участника уже нет). */
export function strayLabel(v: string): string {
  const a = decodeAssignee(v);
  if (a.agent_id !== undefined) return t("Агент {id}", { id: a.agent_id });
  if (a.user_id !== undefined) return t("человек №{id}", { id: a.user_id });
  if (a.name !== undefined) return a.name;
  if (a.role !== undefined) return t("роль: {role}", { role: ROLE_LABEL[a.role] ?? a.role });
  return v;
}
