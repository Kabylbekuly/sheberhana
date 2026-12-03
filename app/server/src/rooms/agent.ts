import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseMentions, topicCode } from "@sheberhana/shared";
import type { Agent, MemberRole, Room, RoomMessage, Topic } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import { insertNotification } from "../db/notifications.ts";
import { getProject } from "../db/projects.ts";
import { getRole } from "../db/roles.ts";
import { addMessage, addSystemMessage, getRoom, getTopic, listMembers, listMessages } from "../db/rooms.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { exportKb } from "../kb/export.ts";
import { runLead } from "../planning/lead-run.ts";
import { logLine, runLogPath } from "../runner/worker-execute.ts";
import { allowedActions, extraActionHelp, runAgentActions } from "./agent-actions.ts";
import type { CaseActions, ExtraAgentAction } from "./agent-actions.ts";
import {
  AGENT_REPLIES_MAX,
  CAP_MARK,
  FAILS_TO_PAUSE,
  FAIL_MARK,
  PAUSE_MARK,
  REPLIES_MARK,
  capHit,
  capNoticed,
  failStreak,
  repliesSinceHuman,
  rolePaused,
} from "./agent-limits.ts";
import { REPLY_FILE, ROOM_ROLE_INFO, RoomAgentReplySchema, THREAD_LAST, buildRoomPrompt, writeThreadFile } from "./prompt.ts";
import type { RoomAgentReply } from "./prompt.ts";

// Один ход агента в чате команды (docs/TEAM-CHAT.md): тред файлом → короткий запуск (runLead, как реплика оркестра)
// → reply.json { text, kind, actions } → сообщение в тему и действия по таблице прав. Расход — в runs/usage,
// run_id — у сообщения хода. Потолки расхода и пауза роли после двух сбоев подряд проверяются до запуска.

type Row = Record<string, unknown>;

/** Чем запускать агента: адаптер движка и модель (выбирает вызывающий по записи агента). */
export interface RoomAgentEngine {
  adapter: EngineAdapter;
  engine: string;
  model?: string | undefined;
}

export interface RoomAgentDeps {
  db: DatabaseSync;
  bus: EventBus;
  logsDir?: string | undefined;
  /** Корень рабочих папок ходов: <dir>/room-<id>/<тема>/<роль>-<агент>. */
  dir: string;
  engineFor(agent: Agent): RoomAgentEngine;
  /** Ход обращения (SPR-43-SERVER-CASE_FLOW). */
  cases: CaseActions;
  signal?: AbortSignal | undefined;
  maxTurns?: number | undefined;
  /** Уведомление владельцу (потолок расхода); нет — запись в уведомления и событие notification. */
  notifyOwner?: ((n: { project_id: number; title: string; text: string; url: string }) => void) | undefined;
  now?: (() => Date) | undefined;
  /** Действия других потоков на этот ход (обсуждение: propose, vote…; rooms/discussion-actions.ts). */
  extraActions?: readonly ExtraAgentAction[] | undefined;
  /** Дополнительные разделы файла треда (предложения обсуждения). */
  threadSections?: ((topic: Topic) => { title: string; text: string }[]) | undefined;
}

export interface RoomAgentCall {
  room_id: number;
  /** null — общий чат комнаты. */
  topic_id: number | null;
  role: MemberRole;
  agent_id: number;
  /** Повод от диспетчера: номера и роли, без текста сообщений (он попадает в промпт). */
  reason: string;
}

export type RoomAgentStatus = "answered" | "failed" | "capped" | "paused" | "skipped";

export interface RoomAgentResult {
  status: RoomAgentStatus;
  run_id: number | null;
  /** Все записанные сообщения хода по порядку. */
  messages: RoomMessage[];
  /** Отклонённые действия: «тип: причина». */
  rejected: string[];
  error?: string;
}

const DEFAULT_MAX_TURNS = 20;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Первое и последние THREAD_LAST сообщений темы (или общего чата). */
function threadMessages(db: DatabaseSync, roomId: number, topicId: number | null): { messages: RoomMessage[]; skipped: number } {
  const last = listMessages(db, roomId, { topic_id: topicId, limit: THREAD_LAST });
  const head = db.prepare("SELECT MIN(id) AS first, COUNT(*) AS n FROM room_messages WHERE room_id = ? AND topic_id IS ?").get(roomId, topicId) as Row;
  const firstId = head.first === null ? null : Number(head.first);
  if (firstId === null || last.length === 0 || last[0]!.id === firstId) return { messages: last, skipped: 0 };
  const first = listMessages(db, roomId, { topic_id: topicId, before: firstId + 1, limit: 1 });
  return { messages: [...first, ...last], skipped: Number(head.n) - last.length - first.length };
}

async function readReply(file: string): Promise<{ reply: RoomAgentReply } | { error: string }> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { error: "файл ответа не создан" };
  }
  if (raw.trim() === "") return { error: "файл ответа пуст" };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { error: "файл ответа — не JSON" };
  }
  const parsed = RoomAgentReplySchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { error: `неверный ответ — ${where}${issue?.message ?? "не по схеме"}` };
  }
  return { reply: parsed.data };
}

/** Сообщение и тема — на шину, как у маршрутов чата (room.message / room.topic). */
function emitMessages(bus: EventBus, room: Room, topic: Topic | null, messages: RoomMessage[]): void {
  for (const m of messages) {
    bus.emit({
      type: "room.message",
      project_id: room.project_id,
      room_id: room.id,
      topic_num: topic?.num ?? null,
      message: { ...m, mentions: parseMentions(m.text) },
    });
  }
}

function emitTopic(bus: EventBus, room: Room, topic: Topic): void {
  bus.emit({ type: "room.topic", project_id: room.project_id, room_id: room.id, topic: { ...topic, code: topicCode(topic) } });
}

function defaultNotify(deps: RoomAgentDeps, n: { project_id: number; title: string; text: string; url: string }, time: string): void {
  // Отдельного вида уведомления для чата нет (CHECK в базе): потолок расхода — «запас на исходе».
  const notification = insertNotification(deps.db, { kind: "quota_warn", project_id: n.project_id, title: n.title, text: n.text, url: n.url, time, channels: ["app"] });
  deps.bus.emit({ type: "notification", project_id: n.project_id, notification });
}

/**
 * Ход агента. Не бросает: сбой движка, файла или схемы — системное сообщение «<Роль> не ответил: причина»;
 * второй сбой подряд у роли в теме — «роль на паузе». Потолок расхода — агент молчит, в тему (раз в день)
 * системное сообщение и уведомление владельцу.
 */
export async function roomAgentTurn(deps: RoomAgentDeps, call: RoomAgentCall): Promise<RoomAgentResult> {
  const { db, bus } = deps;
  const at = deps.now?.() ?? new Date();
  const time = nowSecond(at);
  const day = time.slice(0, 10);
  const result = (status: RoomAgentStatus, extra: Partial<RoomAgentResult> = {}): RoomAgentResult => ({
    status,
    run_id: null,
    messages: [],
    rejected: [],
    ...extra,
  });

  const room = getRoom(db, call.room_id);
  const topic = call.topic_id === null ? null : (getTopic(db, call.topic_id) ?? null);
  const agent = getAgent(db, call.agent_id);
  const project = room ? getProject(db, room.project_id) : undefined;
  if (!room || !project || !agent || agent.archived_at || (call.topic_id !== null && (!topic || topic.room_id !== room.id))) {
    return result("skipped", { error: "нет комнаты, темы или агента" });
  }
  const actor = `agent:${agent.id}`;
  const isMember = listMembers(db, room.id).some((m) => m.kind === "agent" && m.agent_id === agent.id && m.role === call.role);
  if (!isMember) return result("skipped", { error: `${actor} не участник комнаты в роли ${call.role}` });

  const title = ROOM_ROLE_INFO[call.role].title;
  const system = (text: string, runId: number | null): RoomMessage =>
    addSystemMessage(db, { room_id: room.id, topic_id: topic?.id ?? null, author_role: call.role, text, run_id: runId, time: nowSecond(deps.now?.() ?? new Date()) });

  if (rolePaused(db, room.id, call.topic_id, call.role)) return result("paused");

  const cap = capHit(db, room, call.topic_id, day);
  if (cap) {
    const messages: RoomMessage[] = [];
    if (!capNoticed(db, room.id, call.topic_id, day, cap.cap)) {
      const what = cap.which === "topic" ? "темы" : "чата за день";
      const text = `${CAP_MARK} ${what}: $${cap.spent.toFixed(2)} из $${cap.cap.toFixed(2)} — агенты здесь молчат, пока владелец не поднимет потолок`;
      messages.push(system(text, null));
      emitMessages(bus, room, topic, messages);
      const n = {
        project_id: room.project_id,
        title: `Чат: ${CAP_MARK} ${topic ? topicCode(topic) : "общего чата"}`,
        text: `${title} не ответил: ${CAP_MARK} ${what} ($${cap.spent.toFixed(2)} из $${cap.cap.toFixed(2)})`,
        url: `/p/${room.project_id}/room${topic ? `/${topic.num}` : ""}`,
      };
      try {
        if (deps.notifyOwner) deps.notifyOwner(n);
        else defaultNotify(deps, n, time);
      } catch {
        /* уведомление — не повод ронять ход */
      }
    }
    return result("capped", { messages });
  }

  // обсуждение ограничено раундами (MAX_ROUNDS) и потолком расхода: лимит ответов после человека там не действует
  const replies = topic?.kind === "discussion" ? { count: 0, noticed: true } : repliesSinceHuman(db, room.id, call.topic_id);
  if (replies.count >= AGENT_REPLIES_MAX) {
    const messages: RoomMessage[] = [];
    if (!replies.noticed) {
      messages.push(system(`${REPLIES_MARK}: ${AGENT_REPLIES_MAX} сообщений агентов после владельца — напишите, чтобы агенты продолжили`, null));
      emitMessages(bus, room, topic, messages);
    }
    return result("capped", { messages });
  }

  let runId: number | null = null;
  const dir = path.join(deps.dir, `room-${room.id}`, topic ? `topic-${topic.num}` : "general", `${call.role}-${agent.id}`);
  const log = async (text: string) => {
    if (!deps.logsDir || runId === null) return;
    try {
      await fs.appendFile(runLogPath(deps.logsDir, runId), logLine("room", text));
    } catch {
      /* лог — не повод ронять ход */
    }
  };

  const fail = (reason: string): RoomAgentResult => {
    const messages = [system(`${title} ${FAIL_MARK} ${reason}`, runId)];
    if (failStreak(db, room.id, call.topic_id, call.role) >= FAILS_TO_PAUSE) {
      messages.push(system(`${PAUSE_MARK} ${title} — ${FAILS_TO_PAUSE} сбоя подряд, в этой теме молчит; позовите @${call.role}, чтобы снять паузу`, null));
    }
    emitMessages(bus, room, topic, messages);
    return result("failed", { run_id: runId, messages, error: reason });
  };

  try {
    const thread = threadMessages(db, room.id, call.topic_id);
    const agentNames = new Map<number, string>();
    for (const m of listMembers(db, room.id)) {
      if (m.agent_id !== null && !agentNames.has(m.agent_id)) agentNames.set(m.agent_id, getAgent(db, m.agent_id)?.name ?? String(m.agent_id));
    }
    const threadFile = await writeThreadFile(dir, { topic, ...thread, agentNames, sections: topic && deps.threadSections ? deps.threadSections(topic) : [] });
    const replyFile = path.join(dir, REPLY_FILE);
    await fs.rm(replyFile, { force: true });
    const kb = await exportKb(db, project.id, path.join(dir, "kb"));
    const teamRole = agent.role_id !== undefined ? getRole(db, agent.role_id) : undefined;

    const eng = deps.engineFor(agent);
    const prompt = buildRoomPrompt({
      role: call.role,
      agentKey: actor,
      agentName: agent.name,
      instructions: [teamRole?.instruction ?? "", agent.instruction ?? ""],
      projectName: project.name,
      topicCode: topic ? topicCode(topic) : null,
      reason: call.reason,
      threadFile,
      replyFile,
      dir,
      kbDir: kb?.dir,
      actions: allowedActions(call.role, topic),
      extraHelp: extraActionHelp(deps.extraActions, call.role, topic),
    });
    const res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: eng.adapter,
        engine: eng.engine,
        ...(eng.model ? { model: eng.model } : {}),
        agent: agent.name,
        agent_id: agent.id,
        logLabel: `чат · ${topic ? topicCode(topic) : "общий"} · ${call.role}`,
        cwd: project.path,
        outDir: dir,
        ...(kb ? { kbDir: kb.dir } : {}),
        prompt,
        maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        signal: deps.signal ?? new AbortController().signal,
        onStart(run) {
          runId = run.id;
        },
      },
    );
    runId = res.run.id;
    if (res.outcome === "stopped") return fail("остановлено");

    const parsed = await readReply(replyFile);
    if ("error" in parsed) {
      const engineSays = res.endError || (detectEngineLimit(eng.engine, res.lastText) ? res.lastText.slice(0, 300) : "");
      return fail(engineSays ? `${parsed.error}; движок: ${engineSays}` : parsed.error);
    }

    const reply = parsed.reply;
    const messages: RoomMessage[] = [
      addMessage(db, actor, {
        room_id: room.id,
        topic_id: topic?.id ?? null,
        author_role: call.role,
        text: reply.text,
        kind: reply.kind,
        run_id: runId,
        time: nowSecond(deps.now?.() ?? new Date()),
      }),
    ];
    const pending: string[] = [];
    const acted = runAgentActions(
      { db, cases: deps.cases, room_id: room.id, topic, role: call.role, actor, run_id: runId, time: nowSecond(deps.now?.() ?? new Date()), log: (t) => pending.push(t), extra: deps.extraActions },
      reply.actions,
    );
    for (const t of pending) await log(t);
    messages.push(...acted.messages);
    emitMessages(bus, room, topic, messages);
    if (topic && acted.done.length > 0) {
      const fresh = getTopic(db, topic.id);
      if (fresh) emitTopic(bus, room, fresh);
    }
    return result("answered", { run_id: runId, messages, rejected: acted.rejected });
  } catch (e) {
    return fail(errorText(e));
  }
}
