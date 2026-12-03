import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CHAT_REPLY_MAX } from "@sheberhana/shared";
import type { Agent, ChatMessage, EngineEvent } from "@sheberhana/shared";
import { budgetOver } from "../core/budget.ts";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import { addChatMessage, chatHistory, getChat, getChatTurnRow, markAnswered, pendingOwnerMessages, resolveMainAgent, setChatSession } from "../db/chats.ts";
import { getProject, listProjects } from "../db/projects.ts";
import { usageSince } from "../db/runs.ts";
import { listTasks } from "../db/tasks.ts";
import { isClaudeSessionId } from "../engines/claude.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { ChatIsolation, EngineAdapter } from "../engines/types.ts";
import { exportKb } from "../kb/export.ts";
import { runLead } from "../planning/lead-run.ts";
import { nextSprint } from "../planning/prompt.ts";
import { eventRunStep } from "../runner/session.ts";
import { agentInstruction } from "../runner/worker-context.ts";
import { type ChatHands, openChatHands } from "./hands.ts";
import { CHAT_THREAD_LAST, buildChatPrompt, buildResumePrompt, writeChatThreadFile } from "./prompt.ts";

// Ход основной модели чата проекта (SPR-58, этап 1): новые сообщения владельца → runLead (продолжение сессии
// движка или полное задание с тредом файлом) → ответ текстом модели в ленту. Шаги — событиями chat.step,
// расход — в runs/usage. Кто и когда зовёт ход (очередь, один ход на чат, остановка) — chats/queue.

export interface ChatTurnDeps {
  db: DatabaseSync;
  bus: EventBus;
  /** Адаптеры движков по имени (agent.engine). */
  engines: Record<string, EngineAdapter>;
  logsDir?: string | undefined;
  /** Корень папок ходов: папка чата — <dir>/chat-<id>. */
  dir: string;
  maxTurns?: number | undefined;
  now?: (() => Date) | undefined;
  /**
   * Адрес MCP сервиса (http://127.0.0.1:<порт>/mcp) для рук хода на доске; undefined (сервис не слушает порт,
   * тесты на inject) — ход без рук.
   */
  mcpUrl?: (() => string | undefined) | undefined;
}

export interface ChatTurnCall {
  chat_id: number;
  signal?: AbortSignal | undefined;
}

/**
 * idle — нечего делать (нет чата, проект отключён, нет новых сообщений); capped — дневной потолок, ход не запущен;
 * skipped — нет агента или движка; answered — ответ в ленте; stopped — ход остановлен; failed — модель не ответила.
 */
export type ChatTurnStatus = "idle" | "capped" | "skipped" | "answered" | "stopped" | "failed";

export interface ChatTurnResult {
  status: ChatTurnStatus;
  run_id: number | null;
  /** Записанные сообщения хода по порядку. */
  messages: ChatMessage[];
  /** Ответ дан в продолжении сессии движка. */
  resumed: boolean;
}

export const CHAT_TURN_MAX_TURNS = 30;
/** Наибольший кусок текста модели в событии chat.step (как в схеме события). */
export const CHAT_STEP_TEXT_MAX = 4000;
/** Открытые задачи в сводке доски хода: всё, что не закрыто и не в архиве. */
export const CHAT_BOARD_STATUSES = ["draft", "new", "work", "review", "hold"] as const;

const STOPPED_TEXT = "Ход остановлен";
const FAIL_PREFIX = "Модель не ответила: ";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** Первые `max` единиц UTF-16 без разорванной суррогатной пары (эмодзи на границе не становится битым символом). */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const out = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

/**
 * Владелец сессии движка в chats.session_engine: «<движок>#<id агента>», у хода с руками на доске — с «+mcp»
 * (сессия без правил доски не продолжается в ходе с руками, и наоборот). Старые записи (только движок) не продолжаются.
 */
export const chatSessionKey = (agent: Pick<Agent, "id" | "engine">, hands = false) => `${agent.engine}#${agent.id}${hands ? "+mcp" : ""}`;

/** Ход основной модели чата. Не бросает: любой сбой — системное сообщение в чат. */
export async function runChatTurn(deps: ChatTurnDeps, call: ChatTurnCall): Promise<ChatTurnResult> {
  const { db, bus } = deps;
  const now = () => deps.now?.() ?? new Date();
  const signal = call.signal ?? new AbortController().signal;
  const messages: ChatMessage[] = [];
  let runId: number | null = null;
  let resumed = false;
  const done = (status: ChatTurnStatus): ChatTurnResult => ({ status, run_id: runId, messages, resumed });

  let projectId = 0;
  let upto = 0;
  // ключ MCP хода: отзывается в finally — и после ответа, и при сбое, и при остановке
  let hands: ChatHands | null = null;
  const say = (author: "system" | `agent:${number}`, text: string, extra: { model?: string | null; run_id?: number | null } = {}) => {
    const message = addChatMessage(db, {
      chat_id: call.chat_id,
      author,
      kind: author === "system" ? "system" : "message",
      role_key: null,
      model: extra.model ?? null,
      text: cut(text, CHAT_REPLY_MAX),
      run_id: extra.run_id ?? null,
      time: nowSecond(now()),
    });
    messages.push(message);
    bus.emit({ type: "chat.message", project_id: projectId, chat_id: call.chat_id, message });
    return message;
  };
  /** Сообщения владельца до upto отвечены; лента изменилась — chat.changed с новым updated. */
  const close = () => {
    markAnswered(db, call.chat_id, upto);
    const chat = getChat(db, projectId, call.chat_id);
    if (chat) bus.emit({ type: "chat.changed", project_id: projectId, chat });
  };

  try {
    const row = getChatTurnRow(db, call.chat_id);
    if (!row) return done("idle");
    projectId = row.project_id;
    const project = getProject(db, row.project_id);
    if (!project) return done("idle");
    const pending = pendingOwnerMessages(db, row.id);
    if (pending.length === 0) return done("idle");
    upto = pending.at(-1)!.id;
    if (project.archived) {
      say("system", "Проект отключён — ход не запущен");
      close();
      return done("skipped");
    }

    // дневной потолок проекта: сообщения остаются неотвеченными до следующего дня или поднятого потолка
    const cap = project.default_budget_usd;
    if (cap !== undefined && cap > 0) {
      const since = `${nowSecond(now()).slice(0, 10)} 00:00:00`;
      const spent = usageSince(db, since, project.id);
      if (budgetOver(spent, { usd: cap }, since)) {
        say("system", `Дневной потолок проекта: ${usd(spent.cost_usd)} из ${usd(cap)} — ход не запущен`);
        const chat = getChat(db, projectId, row.id);
        if (chat) bus.emit({ type: "chat.changed", project_id: projectId, chat });
        return done("capped");
      }
    }

    let agent: Agent | undefined;
    if (row.agent_id !== null) {
      agent = getAgent(db, row.agent_id);
      if (!agent || agent.archived_at !== undefined) {
        say("system", `${FAIL_PREFIX}агент чата ${agent ? `«${agent.name}» в архиве` : `№${row.agent_id} не найден`}`);
        close();
        return done("skipped");
      }
    } else {
      agent = resolveMainAgent(db, project.id);
      if (!agent) {
        say("system", `${FAIL_PREFIX}у проекта нет основной модели — выберите агента чата`);
        close();
        return done("skipped");
      }
    }
    const adapter = deps.engines[agent.engine];
    if (!adapter) {
      say("system", `${FAIL_PREFIX}движок ${agent.engine} агента «${agent.name}» недоступен`);
      close();
      return done("skipped");
    }
    // профиль песочницы хода чата (chatIsolation) и noShell применяет не каждый движок: молча пропущенное поле
    // открыло бы модели базу sheberhana, логи и другие проекты — такому движку ход чата не даём
    if (adapter.chatIsolation !== true) {
      say("system", `${FAIL_PREFIX}движок ${agent.engine} агента «${agent.name}» не закрывает ходу чата файлы сервиса и других проектов — выберите модель Claude`);
      close();
      return done("skipped");
    }
    if (signal.aborted) {
      say("system", STOPPED_TEXT);
      close();
      return done("stopped");
    }

    const dir = path.join(deps.dir, `chat-${row.id}`);
    // руки на доске — только у движка, который подключает MCP, и когда сервис слушает порт
    const mcpUrl = adapter.mcp === true ? deps.mcpUrl?.() : undefined;
    const withHands = mcpUrl !== undefined && mcpUrl !== "";
    // сессия принадлежит паре «движок + агент»: смена основной модели проекта (agent_id чата null) — новая сессия
    const sessionKey = chatSessionKey(agent, withHands);
    const engine = agent.engine;
    const sessionId = row.engine_session_id;
    const claudeSession = engine === "claude" || engine === "claude-api";
    const canResume = adapter.resume === true && sessionId !== null && row.session_engine === sessionKey
      && (!claudeSession || isClaudeSessionId(sessionId));

    // тред — всегда: при сбое продолжения runLead сам перезапускается полным заданием
    const history = chatHistory(db, row.id, { beforeId: pending[0]!.id, first: 1, last: CHAT_THREAD_LAST });
    const thread = [...history.first, ...history.last];
    let threadFile: string | null = null;
    if (thread.length > 0) {
      const agentNames = new Map<number, string>();
      for (const m of thread) {
        const a = /^agent:(\d+)$/.exec(m.author);
        if (!a) continue;
        const id = Number(a[1]);
        if (!agentNames.has(id)) agentNames.set(id, getAgent(db, id)?.name ?? `агент ${id}`);
      }
      threadFile = await writeChatThreadFile(dir, { messages: thread, skipped: history.skipped, agentNames });
    } else {
      await fs.mkdir(dir, { recursive: true });
    }

    // база знаний — на полном задании; при продолжении папка уже есть с прошлого хода
    const kbPath = path.join(dir, "kb");
    let kbDir: string | undefined;
    if (canResume) {
      kbDir = await fs.stat(kbPath).then((s) => (s.isDirectory() ? kbPath : undefined), () => undefined);
    } else {
      kbDir = (await exportKb(db, project.id, kbPath))?.dir;
    }

    // сводка доски — только по project_id чата: модели незачем искать доску самой (база ей закрыта песочницей)
    const board = listTasks(db, project.id, { status: [...CHAT_BOARD_STATUSES] });
    // ключ своего чата на один ход; конфигурация — текстом в аргументе, не файлом (папку хода модель читает);
    // изоляцию проекта держит сервер
    if (withHands) hands = await openChatHands(db, { project_id: project.id, chat_id: row.id, dir, url: mcpUrl });
    const prompt = buildChatPrompt({
      ...(hands ? { hands: { projectId: project.id, sprint: nextSprint(listTasks(db, project.id)) } } : {}),
      agentInstruction: agentInstruction(db, agent),
      projectName: project.name,
      dir,
      kbDir: kbDir ?? null,
      threadFile,
      messages: pending,
      board,
    });
    // профиль песочницы хода чата: закрыты SHEBERHANA_HOME (кроме папки чата и kbDir), другие проекты и их папки Claude Code
    const isolation: ChatIsolation = {
      projectDir: project.path,
      otherProjects: listProjects(db).filter((p) => p.id !== project.id).map((p) => p.path),
      allow: [dir, ...(kbDir ? [kbDir] : [])],
    };
    // runLead собирает задание сам: поле профиля ставит обёртка адаптера, каждый запуск (и перезапуск после сбоя
    // продолжения) получает его
    const mcpConfig = hands?.config;
    const isolated: EngineAdapter = {
      ...adapter,
      run: (job) => adapter.run({ ...job, chatIsolation: isolation, ...(mcpConfig ? { mcpConfig } : {}) }),
    };
    const sessionAgent = row.agent_id;
    const stepText = (ev: EngineEvent) => (ev.type === "text" && ev.text.trim() !== "" ? { text: cut(ev.text, CHAT_STEP_TEXT_MAX) } : {});

    const res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: isolated,
        engine,
        ...(agent.model ? { model: agent.model } : {}),
        agent: agent.name,
        agent_id: agent.id,
        logLabel: `чат №${row.id}`,
        cwd: project.path,
        outDir: dir,
        ...(kbDir ? { kbDir } : {}),
        prompt,
        ...(canResume ? { resumeSessionId: sessionId, resumePrompt: buildResumePrompt(pending, board) } : {}),
        maxTurns: deps.maxTurns ?? CHAT_TURN_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        // в задание попадает текст файлов проекта, базы знаний и треда: инъекция не должна получить запись, доску
        // и оболочку (даже git diff пишет файлы через --output) — только Read, Glob, Grep
        readOnly: true,
        noShell: true,
        signal,
        onStart(run) {
          runId = run.id;
        },
        onSession(id) {
          // движок без продолжения: сессию не храним, следующий ход всё равно полным заданием
          if (adapter.resume === true) setChatSession(db, row.id, { agent_id: sessionAgent, session_id: id, engine: sessionKey });
        },
        onEvent(ev) {
          if (runId === null || (ev.type !== "step" && ev.type !== "text")) return;
          const step = eventRunStep(ev, nowSecond(now()));
          if (!step) return;
          bus.emit({ type: "chat.step", project_id: projectId, chat_id: row.id, run_id: runId, step, ...stepText(ev) });
        },
      },
    );
    runId = res.run.id;
    resumed = res.resumed;
    bus.emit({ type: "chat.step", project_id: projectId, chat_id: row.id, run_id: runId, step: null });

    const model = res.run.model ?? agent.model ?? null;
    if (res.outcome === "stopped") {
      say("system", STOPPED_TEXT, { run_id: runId });
      close();
      return done("stopped");
    }
    if (res.outcome === "ok" && res.lastText.trim() !== "") {
      say(`agent:${agent.id}`, res.lastText.trim(), { model, run_id: runId });
      close();
      return done("answered");
    }
    const limit = detectEngineLimit(engine, res.lastText);
    const why = res.endError || limit?.text || (res.outcome === "ok" ? "пустой ответ" : "движок завершился с ошибкой");
    say("system", `${FAIL_PREFIX}${why}`, { run_id: runId });
    close();
    return done("failed");
  } catch (e) {
    try {
      say("system", `${FAIL_PREFIX}${errorText(e)}`, { run_id: runId });
    } catch {
      /* сообщение о сбое не записалось — ход всё равно не бросает */
    } finally {
      // сообщения владельца отвечены и при сбое записи сообщения: иначе очередь берёт их снова и снова
      try {
        if (upto > 0) close();
      } catch {
        /* база недоступна — ход всё равно не бросает */
      }
    }
    return done("failed");
  } finally {
    // ключ хода отозван (вызов /mcp с ним — 401); close() не бросает, не отозванный ключ отзовёт повтор.
    // Отзыв после ответа, сбоя и остановки проверяют тесты хода в test/chats-hands.test.ts.
    hands?.close();
  }
}
