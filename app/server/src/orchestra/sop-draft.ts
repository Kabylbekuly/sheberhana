import type { OrchestraMessage, OrchestraRole, OrchestraSopDraft } from "@sheberhana/shared";

export type QuorumVerdict = { kind: "ACK" } | { kind: "OBJECTION"; section: "spec" | "contract" | "tasks"; text: string };

/** Только отдельный ACK означает согласие. OBJECTION задаёт полную новую редакцию блока. */
export function parseQuorumVerdict(text: string): QuorumVerdict | null {
  if (text.trim() === "ACK") return { kind: "ACK" };
  const match = /^OBJECTION:\s*(spec|contract|tasks|ТЗ|контракт|задачи)\s*:\s*(\S[\s\S]*)$/i.exec(text.trim());
  if (!match) return null;
  const section = ({ "тз": "spec", "контракт": "contract", "задачи": "tasks" } as const)[match[1]!.toLowerCase() as "тз" | "контракт" | "задачи"]
    ?? match[1]!.toLowerCase() as "spec" | "contract" | "tasks";
  return { kind: "OBJECTION", section, text: match[2]!.trim() };
}

/** Проекция журнала сборки: единый черновик и согласия только с неизменённой версией.
 * Весь параллельный раунд читает один снимок. Любая правка в нём отменяет ВСЕ ACK этого раунда.
 * Журнал — долговечное хранилище; проекция одинакова после перезапуска и при чтении API.
 */
export function sopState(goal: string, roles: OrchestraRole[], messages: OrchestraMessage[]) {
  const draft: OrchestraSopDraft = { revision: 0, spec: [goal], contract: [], tasks: [] };
  const acks = new Set<string>();
  let round: number | undefined;
  let changed = false;
  const pending = new Map<string, boolean>();
  const flush = () => {
    if (changed) acks.clear();
    else for (const [key, ack] of pending) { if (ack) acks.add(key); else acks.delete(key); }
    changed = false;
    pending.clear();
  };
  const update = (section: "spec" | "contract" | "tasks", text: string, replace = false) => {
    const next = replace ? [text] : [...new Set([...draft[section], text])];
    if (JSON.stringify(next) === JSON.stringify(draft[section])) return;
    draft[section] = next;
    draft.revision++;
    changed = true;
  };
  for (const m of messages) {
    if (m.round !== round) { flush(); round = m.round; }
    if (m.kind === "system" && m.author === "orchestrator" &&
      (m.text.startsWith("Заходят:") || m.text.startsWith("Продолжение обсуждения"))) {
      flush(); acks.clear();
    }
    if (m.kind === "system" && m.author === "orchestrator") {
      for (const r of roles) if (m.text.startsWith(`${r.title} не ответила:`)) {
        pending.set(r.key, false); acks.delete(r.key);
      }
    }
    if (m.author === "owner") {
      update("spec", m.text);
      changed = true; // даже повторное вмешательство требует нового согласия
      continue;
    }
    const role = roles.find((r) => r.key === m.author);
    if (!role) continue;
    if (m.kind === "message") {
      const verdict = parseQuorumVerdict(m.text);
      pending.set(role.key, verdict?.kind === "ACK");
      if (verdict?.kind === "OBJECTION") {
        update(verdict.section, verdict.text, true);
        changed = true; // возражение не становится согласием даже при совпадении текста
      } else if (!verdict) update(role.phase === "need" ? "spec" : "contract", m.text);
    } else if (m.kind === "decision") update(role.phase === "need" ? "spec" : "contract", m.text);
    else if (m.kind === "task") update("tasks", `${m.to.join(", ")}: ${m.text}`);
    else if (m.kind === "question") { pending.set(role.key, false); acks.delete(role.key); }
  }
  flush();
  return { draft, acks };
}

export function sopPrompt(draft: OrchestraSopDraft): string {
  return `## SOP-черновик (sop_draft), версия ${draft.revision}\n${JSON.stringify(draft, null, 2)}`;
}
