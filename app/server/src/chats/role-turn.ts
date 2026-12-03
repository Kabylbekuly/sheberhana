import fs from "node:fs/promises";
import path from "node:path";
import { CHAT_REPLY_MAX, ROLE_MODEL_ENGINE } from "@sheberhana/shared";
import type { ChatMessage } from "@sheberhana/shared";
import { budgetOver } from "../core/budget.ts";
import { nowSecond } from "../core/time.ts";
import { getAgent } from "../db/agents.ts";
import { chatMessagesAfter, findClaudeModel, getChatRole, getChatRoleSession, markRoleSeen, setChatRoleSession } from "../db/chat-roles.ts";
import { addChatMessage, chatHistory, getChat, getChatTurnRow } from "../db/chats.ts";
import { getProject, listProjects } from "../db/projects.ts";
import { getRoleByKey } from "../db/roles.ts";
import { usageSince } from "../db/runs.ts";
import { listTasks } from "../db/tasks.ts";
import { isClaudeSessionId } from "../engines/claude.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { ChatIsolation, EngineAdapter } from "../engines/types.ts";
import { exportKb } from "../kb/export.ts";
import { runLead } from "../planning/lead-run.ts";
import { CHAT_THREAD_LAST, chatAuthorLabel, roleAuthorKey, writeChatThreadFile } from "./prompt.ts";
import { type RoleRequest, type RoleThreadMessage, buildRolePrompt, buildRoleResumePrompt } from "./role-prompt.ts";
import { CHAT_BOARD_STATUSES, CHAT_TURN_MAX_TURNS, type ChatTurnDeps } from "./turn.ts";

// Ход роли чата (SPR-60, этап 3 «Роли и критика»): одна роль (Архитектор, Маркетинг…) на своей модели Claude читает
// проект и историю чата и отвечает в ленту сообщением критики. Путь — как у хода основной модели (chats/turn.ts):
// дневной потолок проекта, профиль песочницы хода чата, только чтение без оболочки. Отличия: у роли нет рук на
// доске (ни ключа MCP, ни правил доски), своя сессия движка на пару (чат, роль) и своя папка хода; ответы владельцу
// (chats.answered_id) и сессию основной модели ход роли не трогает. Кто зовёт роли (критика, @роль) — не здесь.

/** Зависимости хода роли — как у хода основной модели, без адреса MCP: рук у роли нет. */
export type RoleTurnDeps = Omit<ChatTurnDeps, "mcpUrl">;

export interface RoleTurnCall {
  chat_id: number;
  role_key: string;
  request: RoleRequest;
  signal?: AbortSignal | undefined;
}

/**
 * answered — критика в ленте; capped — дневной потолок, роль не запускалась; skipped — нет чата, проекта, роли
 * в чате, движка или проект отключён; stopped — ход остановлен; failed — роль не ответила.
 */
export type RoleTurnStatus = "answered" | "capped" | "skipped" | "stopped" | "failed";

export interface RoleTurnResult {
  status: RoleTurnStatus;
  run_id: number | null;
  /** Записанное сообщение хода (критика или системное); null — нечего было писать (нет чата или роли в чате). */
  message: ChatMessage | null;
  /** Ответ дан в продолжении сессии роли. */
  resumed: boolean;
}

/** Сколько новых сообщений (после seen_id роли) цитировать в продолжении сессии. */
export const ROLE_NEW_MAX = 50;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** Первые `max` единиц UTF-16 без разорванной суррогатной пары. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const out = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

/** Подписи авторов для треда: имена агентов и названия ролей из справочника. */
function authorNames(db: RoleTurnDeps["db"], messages: readonly ChatMessage[]) {
  const agentNames = new Map<number, string>();
  const roleTitles = new Map<string, string>();
  for (const m of messages) {
    const a = /^agent:(\d+)$/.exec(m.author);
    if (a) {
      const id = Number(a[1]);
      if (!agentNames.has(id)) agentNames.set(id, getAgent(db, id)?.name ?? `агент ${id}`);
    }
    const key = roleAuthorKey(m.author);
    if (key !== null && !roleTitles.has(key)) roleTitles.set(key, getRoleByKey(db, key)?.title ?? key);
  }
  return { agentNames, roleTitles };
}

/** Ход одной роли чата. Не бросает: любой сбой — системное сообщение с названием роли. */
export async function runRoleTurn(deps: RoleTurnDeps, call: RoleTurnCall): Promise<RoleTurnResult> {
  const { db, bus } = deps;
  const now = () => deps.now?.() ?? new Date();
  const signal = call.signal ?? new AbortController().signal;
  const key = call.role_key;
  let runId: number | null = null;
  let resumed = false;
  let message: ChatMessage | null = null;
  const done = (status: RoleTurnStatus): RoleTurnResult => ({ status, run_id: runId, message, resumed });

  let projectId = 0;
  let title = key;
  /** Сообщение хода в ленту; после — chat.changed. Ответы владельцу (answered_id) не двигаются. */
  const say = (kind: "critique" | "system", text: string, model: string | null = null) => {
    message = addChatMessage(db, {
      chat_id: call.chat_id,
      author: kind === "critique" ? `role:${key}` : "system",
      kind,
      role_key: key,
      model,
      text: cut(text, CHAT_REPLY_MAX),
      run_id: runId,
      time: nowSecond(now()),
    });
    bus.emit({ type: "chat.message", project_id: projectId, chat_id: call.chat_id, message });
    const chat = getChat(db, projectId, call.chat_id);
    if (chat) bus.emit({ type: "chat.changed", project_id: projectId, chat });
    return message;
  };
  const fail = (why: string) => say("system", `${title} не ответил: ${why}`);

  try {
    const row = getChatTurnRow(db, call.chat_id);
    if (!row) return done("skipped");
    projectId = row.project_id;
    const project = getProject(db, row.project_id);
    if (!project) return done("skipped");
    const role = getChatRole(db, row.id, key);
    if (!role) return done("skipped");
    title = role.short_title;
    if (project.archived) {
      say("system", `${title} не запущен: проект отключён`);
      return done("skipped");
    }

    // дневной потолок проекта — как у хода основной модели; роли идут параллельно, последняя может чуть перешагнуть
    const cap = project.default_budget_usd;
    if (cap !== undefined && cap > 0) {
      const since = `${nowSecond(now()).slice(0, 10)} 00:00:00`;
      const spent = usageSince(db, since, project.id);
      if (budgetOver(spent, { usd: cap }, since)) {
        say("system", `${title} не запущен: дневной потолок проекта ${usd(spent.cost_usd)} из ${usd(cap)}`);
        return done("capped");
      }
    }

    const engine = ROLE_MODEL_ENGINE;
    const adapter = deps.engines[engine];
    if (!adapter) {
      fail(`движок ${engine} недоступен`);
      return done("skipped");
    }
    // без профиля песочницы хода чата модели открылись бы база sheberhana, логи и другие проекты — роли не даём
    if (adapter.chatIsolation !== true) {
      fail(`движок ${engine} не закрывает ходу роли файлы сервиса и других проектов`);
      return done("skipped");
    }
    if (signal.aborted) {
      say("system", `${title}: ход остановлен`);
      return done("stopped");
    }

    // модель, которой нет в каталоге (убрана, строка из засева): понятное сообщение вместо ошибки движка
    if (!findClaudeModel(db, role.model)) {
      say("system", `${title} не запущен: модели ${role.model} нет в каталоге моделей — смените модель роли`);
      return done("skipped");
    }

    const model = role.model;
    const session = getChatRoleSession(db, row.id, key) ?? { session_id: null, model: null, seen_id: 0 };
    const sessionId = session.session_id;
    // сессия роли продолжается только на той же модели: смена модели — новая сессия и история файлом
    const canResume = adapter.resume === true && sessionId !== null && session.model === model && isClaudeSessionId(sessionId);

    // что роль увидит на этом ходу: всё до последнего сообщения на старте хода (пришедшее позже — следующему ходу)
    const fresh = chatMessagesAfter(db, row.id, session.seen_id, ROLE_NEW_MAX);
    const upto = fresh.items.at(-1)?.id ?? session.seen_id;

    const dir = path.join(deps.dir, `chat-${row.id}`, `role-${key}`);
    // тред — всегда: при сбое продолжения runLead сам перезапускается полным заданием
    const history = upto > 0 ? chatHistory(db, row.id, { beforeId: upto + 1, first: 1, last: CHAT_THREAD_LAST }) : null;
    const thread = history ? [...history.first, ...history.last] : [];
    let threadFile: string | null = null;
    if (thread.length > 0) {
      threadFile = await writeChatThreadFile(dir, { messages: thread, skipped: history!.skipped, ...authorNames(db, thread) });
    } else {
      await fs.mkdir(dir, { recursive: true });
    }

    const kbPath = path.join(dir, "kb");
    let kbDir: string | undefined;
    if (canResume) {
      kbDir = await fs.stat(kbPath).then((s) => (s.isDirectory() ? kbPath : undefined), () => undefined);
    } else {
      kbDir = (await exportKb(db, project.id, kbPath))?.dir;
    }

    const board = listTasks(db, project.id, { status: [...CHAT_BOARD_STATUSES] });
    const ref = getRoleByKey(db, key);
    const prompt = buildRolePrompt({
      roleTitle: ref?.title ?? role.title,
      roleInstruction: ref?.instruction ?? null,
      roleSummary: ref?.summary ?? null,
      projectName: project.name,
      dir,
      kbDir: kbDir ?? null,
      threadFile,
      request: call.request,
      board,
    });
    let resumePrompt: string | undefined;
    if (canResume) {
      // сообщение-просьба (@роль) — в блоке просьбы, в новых сообщениях его не повторяем
      const askId = call.request.kind === "mention" ? call.request.message.id : null;
      const items = fresh.items.filter((m) => m.id !== askId);
      const names = authorNames(db, items);
      const labeled: RoleThreadMessage[] = items.map((m) => ({ message: m, label: chatAuthorLabel(m, names.agentNames, names.roleTitles) }));
      resumePrompt = buildRoleResumePrompt(labeled, fresh.skipped, call.request);
    }

    const isolation: ChatIsolation = {
      projectDir: project.path,
      otherProjects: listProjects(db).filter((p) => p.id !== project.id).map((p) => p.path),
      allow: [dir, ...(kbDir ? [kbDir] : [])],
    };
    // рук у роли нет: поле MCP-конфига снимается с любого запуска (и перезапуска после сбоя продолжения)
    const isolated: EngineAdapter = {
      ...adapter,
      run: ({ mcpConfig: _mcp, ...job }) => adapter.run({ ...job, chatIsolation: isolation }),
    };

    const res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: project.id,
        adapter: isolated,
        engine,
        model,
        agent: `роль ${key}`,
        logLabel: `чат №${row.id} · ${title}`,
        cwd: project.path,
        outDir: dir,
        ...(kbDir ? { kbDir } : {}),
        prompt,
        ...(canResume && resumePrompt !== undefined ? { resumeSessionId: sessionId, resumePrompt } : {}),
        maxTurns: deps.maxTurns ?? CHAT_TURN_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: [],
        // в задание попадает текст файлов проекта, треда и ответов других ролей: только Read, Glob, Grep
        readOnly: true,
        noShell: true,
        signal,
        onStart(run) {
          runId = run.id;
        },
        onSession(id) {
          // сессию храним вместе с моделью: смена модели роли — новая сессия
          if (adapter.resume === true) setChatRoleSession(db, row.id, key, { session_id: id, model });
        },
      },
    );
    runId = res.run.id;
    resumed = res.resumed;

    // роль убрали из чата, пока шёл ход: в ленту ничего — ни критики, ни сообщения о сбое или остановке
    if (!getChatRole(db, row.id, key)) return done("skipped");
    if (res.outcome === "stopped") {
      say("system", `${title}: ход остановлен`);
      return done("stopped");
    }
    if (res.outcome === "ok" && res.lastText.trim() !== "") {
      say("critique", res.lastText.trim(), model);
      if (upto > 0) markRoleSeen(db, row.id, key, upto);
      return done("answered");
    }
    const limit = detectEngineLimit(engine, res.lastText);
    fail(res.endError || limit?.text || (res.outcome === "ok" ? "пустой ответ" : "движок завершился с ошибкой"));
    return done("failed");
  } catch (e) {
    try {
      fail(errorText(e));
    } catch {
      /* сообщение о сбое не записалось — ход всё равно не бросает */
    }
    return done("failed");
  }
}
