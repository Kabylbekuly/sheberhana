import type { DatabaseSync } from "node:sqlite";
import { ORCHESTRA_GOAL_MAX, topicCode } from "@sheberhana/shared";
import type { Decision, DiscussionNext, Orchestra, Plan, Topic } from "@sheberhana/shared";
import { insertDecision } from "../db/decisions.ts";
import { insertOrchestra, insertOrchestraMessage } from "../db/orchestra.ts";
import { getRoom, getTopic, moveTopic, updateTopic, addMessage } from "../db/rooms.ts";
import { DbError, withTx } from "../db/tx.ts";
import { parseConclusion } from "./discussion-actions.ts";

// Что человек делает с выводом обсуждения (docs/TEAM-CHAT.md, «Вывод»): «Принять» — решение проекта и следующие шаги,
// «Доработать» — назад в «идеи» с комментарием, «Отложить» — dropped. Принимает только человек: у агентов такого действия нет,
// а ключ agent:… / system здесь отклоняется.

/** Предел текста быстрой задачи (QuickTaskBody в api/plans.ts). */
const QUICK_TASK_MAX = 5000;

export interface AcceptDeps {
  db: DatabaseSync;
  /** Быстрая задача техлиду (planner.startQuickTask); нет — next=tasks недоступен. */
  startQuickTask?: ((projectId: number, data: { text: string }) => Promise<Plan>) | undefined;
}

export interface AcceptResult {
  topic: Topic;
  decision: Decision;
  plan: Plan | null;
  orchestra: Orchestra | null;
}

const isHumanKey = (key: string) => key.trim() !== "" && key !== "system" && !key.startsWith("agent:");

function discussionIn(db: DatabaseSync, topicId: number, status: string, what: string): Topic {
  const t = getTopic(db, topicId);
  if (!t) throw new DbError("not_found", `тема ${topicId} не найдена`);
  if (t.kind !== "discussion") throw new DbError("bad_move", `${topicCode(t)} — не обсуждение`);
  if (status !== "*" && t.status !== status) throw new DbError("bad_move", `${topicCode(t)} в статусе «${t.status}»: ${what} — только из «${status}»`);
  return t;
}

/** Текст быстрой задачи техлиду: тема, «Дальше» и «Решили» из вывода. */
export function quickTaskText(t: Topic): string {
  const p = parseConclusion(t.conclusion ?? "");
  return [`Из обсуждения ${topicCode(t)} «${t.title}».`, "", `Дальше: ${p.next || "—"}`, "", `Решили: ${p.decided || "—"}`, ...(p.open ? ["", `Открыто: ${p.open}`] : [])]
    .join("\n")
    .slice(0, QUICK_TASK_MAX);
}

/**
 * «Принять» вывод: решение проекта (decisions, source idea · T-N) с номером в topics.decision_num, тема → accepted.
 * next: tasks — быстрая задача техлиду из «Дальше» (план ждёт одобрения, topics.plan_id); orchestra — оркестр с выводом
 * как целью (topics.orchestra_id; запускает вызывающий); none — только решение. actor — человек, иначе forbidden.
 */
export async function acceptDiscussion(deps: AcceptDeps, topicId: number, opts: { next: DiscussionNext; actor: string; time: string }): Promise<AcceptResult> {
  const { db } = deps;
  if (!isHumanKey(opts.actor)) throw new DbError("forbidden", "принять вывод может только человек");
  const t = discussionIn(db, topicId, "conclusion", "принять");
  if (!t.conclusion?.trim()) throw new DbError("invalid", `${topicCode(t)}: вывода нет`);
  const room = getRoom(db, t.room_id)!;
  if (opts.next === "tasks" && !deps.startQuickTask) throw new DbError("conflict", "планирование не настроено: задачи из вывода создать нельзя");

  // быстрая задача — до записи решения: если техлид не запустился, тема остаётся в выводе
  const plan = opts.next === "tasks" ? await deps.startQuickTask!(room.project_id, { text: quickTaskText(t) }) : null;

  return withTx(db, () => {
    // пока шла быстрая задача, тему могли принять или вернуть — проверяем снова
    const cur = discussionIn(db, topicId, "conclusion", "принять");
    const p = parseConclusion(cur.conclusion ?? "");
    const code = topicCode(cur);
    const decision = insertDecision(db, {
      project_id: room.project_id,
      title: cur.title,
      status: "accepted",
      context: [`Обсуждение ${code} в чате проекта.`, cur.brief].filter((s) => s.trim() !== "").join("\n\n"),
      decision: p.decided || (cur.conclusion ?? ""),
      alternatives: p.rejected,
      consequences: [p.open ? `Открыто: ${p.open}` : "", p.next ? `Дальше: ${p.next}` : ""].filter((s) => s !== "").join("\n\n"),
      source_kind: "idea",
      source_ref: code,
      author: opts.actor,
      time: opts.time,
    });
    let orchestra: Orchestra | null = null;
    if (opts.next === "orchestra") {
      const goal = `${code} «${cur.title}»: ${p.decided || cur.conclusion}`.slice(0, ORCHESTRA_GOAL_MAX);
      const c = insertOrchestra(db, { project_id: room.project_id, goal, created: opts.time });
      insertOrchestraMessage(db, { build_id: c.build.id, author: "orchestrator", kind: "system", text: `Из обсуждения ${code}:\n\n${cur.conclusion}`, created: opts.time });
      orchestra = c.orchestra;
    }
    updateTopic(
      db,
      cur.id,
      { decision_num: decision.num, ...(plan ? { plan_id: plan.id } : {}), ...(orchestra ? { orchestra_id: orchestra.id } : {}) },
      opts.time,
    );
    const next = { tasks: "задачи через техлида", orchestra: "в оркестр", none: "без следующих шагов" }[opts.next];
    const topic = moveTopic(db, cur.id, "accepted", opts.actor, opts.time, `решение №${decision.num}, ${next}`);
    return { topic, decision, plan, orchestra };
  });
}

/** «Доработать»: вывод → ideas, комментарий — сообщение человека в теме; раунды продолжаются. */
export function reworkDiscussion(db: DatabaseSync, topicId: number, opts: { comment: string; actor: string; time: string }): Topic {
  if (!isHumanKey(opts.actor)) throw new DbError("forbidden", "вернуть вывод на доработку может только человек");
  return withTx(db, () => {
    const t = discussionIn(db, topicId, "conclusion", "доработать");
    const moved = moveTopic(db, t.id, "ideas", opts.actor, opts.time, "доработать");
    addMessage(db, opts.actor, { room_id: t.room_id, topic_id: t.id, text: opts.comment, time: opts.time });
    return moved;
  });
}

/** «Отложить»: обсуждение → dropped с причиной (из любого незакрытого статуса). */
export function dropDiscussion(db: DatabaseSync, topicId: number, opts: { reason: string; actor: string; time: string }): Topic {
  if (!isHumanKey(opts.actor)) throw new DbError("forbidden", "отложить обсуждение может только человек");
  const t = discussionIn(db, topicId, "*", "отложить");
  return moveTopic(db, t.id, "dropped", opts.actor, opts.time, opts.reason);
}
