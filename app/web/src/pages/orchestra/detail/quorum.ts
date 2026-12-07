import type { OrchestraDetail, OrchestraMessage, OrchestraRole, OrchestraSopDraft, OrchestraStage } from "@sheberhana/shared";
import { t } from "@/i18n";

/** Раздел SOP-черновика. */
export type SopSection = "spec" | "contract" | "tasks";

export const SOP_SECTION_LABEL: Record<SopSection, string> = {
  get spec() { return t("ТЗ"); },
  get contract() { return t("Контракт"); },
  get tasks() { return t("Задачи"); },
};

/** Вердикт одного сообщения роли в раунде кворума. */
export type QuorumVerdict = { kind: "ACK" } | { kind: "OBJECTION"; section: SopSection; text: string };

/** Текущий статус согласия роли по активному SOP-черновику. */
export type RoleQuorum =
  | { status: "ACK" }
  | { status: "OBJECTION"; section: SopSection; text: string }
  | { status: "pending" };

export interface QuorumSnapshot {
  /** Текущая фаза обсуждения («что нужно» или «как сделать»). */
  phase: "need" | "build";
  /** Статус каждой роли сборки по её ключу. */
  byRole: Record<string, RoleQuorum>;
  /** Роли, участвующие в текущем кворуме (текущая фаза + роли с активным вердиктом). */
  activeRoles: OrchestraRole[];
  /** Сколько активных ролей дали ACK на текущую версию черновика. */
  ackCount: number;
  /** Сколько активных ролей выдвинули OBJECTION. */
  objectionCount: number;
}

const SECTION_ALIASES: Record<string, SopSection> = {
  spec: "spec",
  contract: "contract",
  tasks: "tasks",
  "тз": "spec",
  "контракт": "contract",
  "задачи": "tasks",
};

/**
 * Разбор вердикта кворума — по тому же правилу, что `parseQuorumVerdict` сервиса
 * (`app/server/src/orchestra/sop-draft.ts`): только отдельный `ACK` или `OBJECTION: <раздел>: <текст>`.
 */
export function parseQuorumVerdict(text: string): QuorumVerdict | null {
  const trimmed = text.trim();
  if (trimmed === "ACK") return { kind: "ACK" };
  const match = /^OBJECTION:\s*(spec|contract|tasks|ТЗ|контракт|задачи)\s*:\s*(\S[\s\S]*)$/i.exec(trimmed);
  if (!match) return null;
  const key = match[1]!.toLowerCase();
  const section = Object.hasOwn(SECTION_ALIASES, key) ? SECTION_ALIASES[key] : undefined;
  if (!section) return null;
  return { kind: "OBJECTION", section, text: match[2]!.trim() };
}

/** Вердикт сообщения чата: только обычное сообщение (`kind: "message"`) от роли. */
export function messageQuorumVerdict(
  m: Pick<OrchestraMessage, "kind" | "author" | "text">,
): QuorumVerdict | null {
  if (m.kind !== "message" || m.author === "owner" || m.author === "orchestrator") return null;
  return parseQuorumVerdict(m.text);
}

/** Текущая часть обсуждения: после «Заходят: …» (после последнего «Продолжение обсуждения») — `build`, иначе `need`. */
export function currentDiscussionPhase(
  messages: readonly OrchestraMessage[],
  stage?: OrchestraStage,
): "need" | "build" {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === "system" && m.text.startsWith("Продолжение обсуждения")) {
      start = i + 1;
      break;
    }
  }
  const part = messages.slice(start);
  if (part.some((m) => m.kind === "system" && m.text.startsWith("Заходят:"))) return "build";
  return stage === "build" ? "build" : "need";
}

/**
 * Проекция журнала сборки в статусы кворума по ролям — зеркало `sopState` сервиса
 * (`app/server/src/orchestra/sop-draft.ts`): любая правка черновика в раунде отменяет все ACK раунда,
 * переход фазы и «Продолжение обсуждения» сбрасывают кворум; возражения (`OBJECTION`) сохраняются
 * до нового ответа роли или сброса фазы.
 */
export function quorumOf(
  detail: Pick<OrchestraDetail, "orchestra" | "roles" | "messages" | "stage">,
): QuorumSnapshot {
  const { orchestra, roles, messages, stage } = detail;
  const phase = currentDiscussionPhase(messages, stage);

  if (orchestra.kind === "idea") {
    const byRole: Record<string, RoleQuorum> = {};
    for (const r of roles) byRole[r.key] = { status: "pending" };
    return { phase, byRole, activeRoles: [], ackCount: 0, objectionCount: 0 };
  }

  const draft: OrchestraSopDraft = { revision: 0, spec: [orchestra.goal], contract: [], tasks: [] };
  const acks = new Set<string>();
  const objections = new Map<string, { section: SopSection; text: string }>();
  let round: number | undefined;
  let changed = false;
  const pendingAck = new Map<string, boolean>();
  const pendingObj = new Map<string, { section: SopSection; text: string } | null>();

  const flush = () => {
    if (changed) {
      acks.clear();
    } else {
      for (const [key, ack] of pendingAck) {
        if (ack) acks.add(key);
        else acks.delete(key);
      }
    }
    for (const [key, obj] of pendingObj) {
      if (obj) objections.set(key, obj);
      else objections.delete(key);
    }
    changed = false;
    pendingAck.clear();
    pendingObj.clear();
  };

  const update = (section: SopSection, text: string, replace = false) => {
    const next = replace ? [text] : [...new Set([...draft[section], text])];
    if (JSON.stringify(next) === JSON.stringify(draft[section])) return;
    draft[section] = next;
    draft.revision++;
    changed = true;
  };

  for (const m of messages) {
    if (m.round !== round) {
      flush();
      round = m.round;
    }
    if (
      m.kind === "system" &&
      m.author === "orchestrator" &&
      (m.text.startsWith("Заходят:") || m.text.startsWith("Продолжение обсуждения"))
    ) {
      flush();
      acks.clear();
      objections.clear();
    }
    if (m.kind === "system" && m.author === "orchestrator") {
      for (const r of roles) {
        if (m.text.startsWith(`${r.title} не ответила:`)) {
          pendingAck.set(r.key, false);
          pendingObj.set(r.key, null);
          acks.delete(r.key);
          objections.delete(r.key);
        }
      }
    }
    if (m.author === "owner") {
      update("spec", m.text);
      changed = true;
      continue;
    }
    const role = roles.find((r) => r.key === m.author);
    if (!role) continue;
    if (m.kind === "message") {
      const verdict = parseQuorumVerdict(m.text);
      pendingAck.set(role.key, verdict?.kind === "ACK");
      if (verdict?.kind === "OBJECTION") {
        pendingObj.set(role.key, { section: verdict.section, text: verdict.text });
        update(verdict.section, verdict.text, true);
        changed = true;
      } else {
        pendingObj.set(role.key, null);
        if (!verdict) update(role.phase === "need" ? "spec" : "contract", m.text);
      }
    } else if (m.kind === "decision") {
      update(role.phase === "need" ? "spec" : "contract", m.text);
    } else if (m.kind === "task") {
      update("tasks", `${m.to.join(", ")}: ${m.text}`);
    } else if (m.kind === "question") {
      pendingAck.set(role.key, false);
      acks.delete(role.key);
    }
  }
  flush();

  const byRole: Record<string, RoleQuorum> = {};
  for (const r of roles) {
    if (acks.has(r.key)) {
      byRole[r.key] = { status: "ACK" };
    } else {
      const obj = objections.get(r.key);
      byRole[r.key] = obj ? { status: "OBJECTION", ...obj } : { status: "pending" };
    }
  }

  const primary = roles.filter((r) => r.phase === phase);
  const extra = roles.filter((r) => r.phase !== phase && byRole[r.key]?.status !== "pending");
  const activeRoles = primary.length > 0 || extra.length > 0 ? [...primary, ...extra] : roles;
  let ackCount = 0;
  let objectionCount = 0;
  for (const r of activeRoles) {
    const st = byRole[r.key]?.status;
    if (st === "ACK") ackCount++;
    else if (st === "OBJECTION") objectionCount++;
  }

  return { phase, byRole, activeRoles, ackCount, objectionCount };
}
