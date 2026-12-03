import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ORCHESTRA_REPLY_TEXT_MAX, OrchestraReplySchema } from "@sheberhana/shared";
import type { OrchestraBuild, OrchestraMessage, OrchestraReply, OrchestraRole } from "@sheberhana/shared";
import type { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { getOrchestra, insertOrchestraMessage, listOrchestraMessages, listOrchestraRoles } from "../db/orchestra.ts";
import { withTx } from "../db/tx.ts";
import { detectEngineLimit } from "../engines/limit.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { runLead } from "../planning/lead-run.ts";
import { writeChatFile } from "./chat-file.ts";
import type { ChatParticipant } from "./chat-file.ts";
import { parseQuorumVerdict, sopPrompt, sopState } from "./sop-draft.ts";
export { parseQuorumVerdict } from "./sop-draft.ts";

// Один ход одной роли: роль читает chat.md и пишет reply-<раунд>-<ключ>.json; файл разбирается в сообщения чата.

/** Чем запускать роль: движок, модель и агент (выбирает вызывающий — модерация раундов). */
export interface ReplyEngine {
  adapter: EngineAdapter;
  engine: string;
  model?: string | undefined;
  agent: string;
  agent_id?: number | undefined;
}

export interface ReplyDeps {
  db: DatabaseSync;
  bus: EventBus;
  logsDir?: string | undefined;
  project: { id: number; path: string; main_branch: string };
  /** Рабочая папка хода: туда пишутся chat.md и reply-файлы (единственное место записи роли). */
  dir: string;
  /** Папка выгрузки базы знаний (только чтение); нет — базы знаний у проекта нет. */
  kbDir?: string | undefined;
  engineFor(role: OrchestraRole): ReplyEngine;
  signal: AbortSignal;
  maxTurns?: number | undefined;
}

export interface ReplyInput {
  build: OrchestraBuild;
  role: OrchestraRole;
  /** О чём сейчас слово. */
  about: string;
  /** Номер раунда; по умолчанию — раунд последнего сообщения чата. */
  round?: number | undefined;
}

export interface ReplyResult {
  /** Все сохранённые сообщения в порядке записи. */
  messages: OrchestraMessage[];
  /** Ответ принят (false — вместо него сообщение `system`). */
  answered: boolean;
  run_id: number | null;
  /** Причина, если ответа нет (текст после «не ответила:»). */
  error?: string;
  verdict?: ReturnType<typeof parseQuorumVerdict>;
}

const DEFAULT_MAX_TURNS = 30;

export function replyFileName(round: number, key: string): string {
  return `reply-${round}-${key}.json`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Знания роли: «kb:<id>» — страница базы знаний, остальное — путь в проекте. */
function knowledgeLines(role: OrchestraRole, projectPath: string, kbDir: string | undefined): string[] {
  const lines: string[] = [];
  for (const k of role.knowledge) {
    const m = /^kb:(\d+)$/.exec(k);
    if (m) {
      if (kbDir) lines.push(`- страница базы знаний: ${path.join(kbDir, `page-${m[1]}.md`)}`);
    } else {
      lines.push(`- ${path.isAbsolute(k) ? k : path.join(projectPath, k)}`);
    }
  }
  return lines;
}

function buildPrompt(
  deps: ReplyDeps,
  role: OrchestraRole,
  about: string,
  round: number,
  chatFile: string,
  replyFile: string,
): string {
  const know = knowledgeLines(role, deps.project.path, deps.kbDir);
  return [
    role.instruction.trim() || `Ты — ${role.title}.`,
    "",
    `В этом чате ты ${role.title} (@${role.key}, права: ${role.rights}).`,
    `Сейчас раунд ${round}. О чём слово: ${about.trim() || "свободно, по цели чата"}.`,
    "",
    `Весь чат — в файле ${chatFile}. Прочитай его целиком и ответь одним сообщением.`,
    `Файлы проекта (${deps.project.path}) и база знаний — только чтение; писать можно только в ${deps.dir}.`,
    ...(deps.kbDir ? [`База знаний проекта: ${deps.kbDir} (оглавление — INDEX.md, ответы владельца — QUESTIONS.md).`] : []),
    ...(know.length > 0 ? ["", "Твои знания — прочитай до ответа:", ...know] : []),
    "",
    `Ответ запиши JSON-файлом ${replyFile} и больше ничего не пиши. Поля:`,
    `- text (обязательно, до ${ORCHESTRA_REPLY_TEXT_MAX} символов) — твоё сообщение;`,
    `- to — ключи ролей, к кому обращаешься (пусто — ко всем);`,
    `- decisions — список строк: принятые решения;`,
    `- tasks — список {"to": "ключ роли", "text": "поручение"};`,
    `- questions — список {"to": "ключ роли или owner", "text": "вопрос", "blocking": true|false}.`,
  ].join("\n");
}

async function readReply(file: string): Promise<{ reply: OrchestraReply } | { error: string }> {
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
  const parsed = OrchestraReplySchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { error: `неверный ответ — ${where}${issue?.message ?? "не по схеме"}` };
  }
  return { reply: parsed.data };
}

/**
 * Один ход роли. Чат не падает: любой сбой (движок, файл, схема) превращается в сообщение `system`
 * «<роль> не ответила: причина», и ход считается сделанным.
 */
export async function replyTurn(deps: ReplyDeps, input: ReplyInput): Promise<ReplyResult> {
  const { db, bus } = deps;
  const { build, role } = input;
  const orchestra = getOrchestra(db, build.orchestra_id);
  if (!orchestra) throw new Error(`Оркестр ${build.orchestra_id} не найден`);

  const roles = listOrchestraRoles(db, build.id);
  const history = listOrchestraMessages(db, build.id);
  const round = input.round ?? history.reduce((max, m) => Math.max(max, m.round), 0);
  let runId: number | null = null;

  /** Пишет сообщения одной транзакцией; с `linked` остальные ссылаются (reply_to) на первое. */
  const save = (list: Parameters<typeof insertOrchestraMessage>[1][], linked = false): OrchestraMessage[] => {
    const saved = withTx(db, () => {
      const out: OrchestraMessage[] = [];
      for (const m of list) {
        const head = out[0];
        out.push(insertOrchestraMessage(db, linked && head ? { ...m, reply_to: head.id } : m));
      }
      return out;
    });
    for (const message of saved) {
      bus.emit({ type: "orchestra.message", project_id: orchestra.project_id, orchestra_id: orchestra.id, build: build.number, message });
    }
    return saved;
  };
  const fail = (reason: string): ReplyResult => {
    const messages = save([
      {
        build_id: build.id,
        author: "orchestrator",
        kind: "system",
        text: `${role.title} не ответила: ${reason}`,
        round,
        run_id: runId,
        created: nowSecond(),
      },
    ]);
    return { messages, answered: false, run_id: runId, error: reason };
  };

  try {
    const participants: ChatParticipant[] = roles.map((r) => ({ role: r, model: deps.engineFor(r).model }));
    const chatFile = await writeChatFile(deps.dir, { goal: orchestra.goal, participants, messages: history });
    const replyFile = path.join(deps.dir, replyFileName(round, role.key));
    await fs.rm(replyFile, { force: true });

    const eng = deps.engineFor(role);
    const res = await runLead(
      { db, bus, ...(deps.logsDir !== undefined ? { logsDir: deps.logsDir } : {}) },
      {
        project_id: deps.project.id,
        adapter: eng.adapter,
        engine: eng.engine,
        ...(eng.model ? { model: eng.model } : {}),
        agent: eng.agent,
        ...(eng.agent_id !== undefined ? { agent_id: eng.agent_id } : {}),
        logLabel: `оркестр №${orchestra.id} · сборка ${build.number} · ${role.key} · раунд ${round}`,
        cwd: deps.project.path,
        outDir: deps.dir,
        ...(deps.kbDir ? { kbDir: deps.kbDir } : {}),
        prompt: buildPrompt(deps, role, input.about, round, chatFile, replyFile) + (orchestra.kind === "idea" ? "" : "\n\n" +
          sopPrompt(sopState(orchestra.goal, roles, history).draft) +
          "\nПроверь текущий SOP-черновик. Если согласен без замечаний, text должен быть ровно ACK, без решений, задач и вопросов. " +
          "Иначе text: OBJECTION: spec|contract|tasks: полная исправленная редакция раздела. " +
          "spec — цели/ТЗ; contract — общий контракт API и таблиц; tasks — задачи с исполнителями и непересекающимися scope. Сохраняй остальные требования раздела."),
        maxTurns: deps.maxTurns ?? DEFAULT_MAX_TURNS,
        mainBranch: deps.project.main_branch,
        allowedCommands: [],
        signal: deps.signal,
        onStart(run) {
          runId = run.id;
        },
      },
    );
    runId = res.run.id;

    if (res.outcome === "stopped") return fail("остановлено");
    const parsed = await readReply(replyFile);
    if ("error" in parsed) {
      // отказ по лимиту может прийти и последним текстом движка при нулевом коде — тогда он тоже попадает в причину
      const engineSays = res.endError || (detectEngineLimit(eng.engine, res.lastText) ? res.lastText.slice(0, 300) : "");
      const why = (res.outcome === "failed" || !res.endError) && engineSays ? `${parsed.error}; движок: ${engineSays}` : parsed.error;
      return fail(why);
    }
    const messages = save(replyMessages(build, role, roles, parsed.reply, round, runId), true);
    return { messages, answered: true, run_id: runId, verdict: parseQuorumVerdict(parsed.reply.text) };
  } catch (e) {
    return fail(errorText(e));
  }
}

/** Сообщения из разобранного ответа: основное, решения, поручения, вопросы, затем пометка об отброшенных адресатах. */
function replyMessages(
  build: OrchestraBuild,
  role: OrchestraRole,
  roles: OrchestraRole[],
  reply: OrchestraReply,
  round: number,
  runId: number | null,
): Parameters<typeof insertOrchestraMessage>[1][] {
  const keys = new Set(roles.map((r) => r.key));
  const created = nowSecond();
  const dropped: string[] = [];
  const known = (k: string): boolean => keys.has(k) && k !== role.key;
  const base = { build_id: build.id, author: role.key, round, run_id: runId, created };

  const to: string[] = [];
  for (const k of reply.to) {
    if (known(k)) {
      if (!to.includes(k)) to.push(k);
    } else dropped.push(`«${k}» (в обращении)`);
  }

  // основное сообщение — первое: на него ссылаются остальные (reply_to)
  const list: Parameters<typeof insertOrchestraMessage>[1][] = [{ ...base, to, kind: "message", text: reply.text }];
  for (const d of reply.decisions) list.push({ ...base, to: [], kind: "decision", text: d });
  for (const t of reply.tasks) {
    if (known(t.to)) list.push({ ...base, to: [t.to], kind: "task", text: t.text });
    else dropped.push(`«${t.to}» (поручение: ${t.text})`);
  }
  for (const q of reply.questions) {
    if (q.to === "owner" || known(q.to)) {
      list.push({ ...base, to: [q.to], kind: "question", text: q.text, blocking: q.blocking });
    } else dropped.push(`«${q.to}» (вопрос: ${q.text})`);
  }
  if (dropped.length > 0) {
    list.push({
      ...base,
      author: "orchestrator",
      to: [],
      kind: "system",
      text: `${role.title}: адресат не найден в чате, отброшено — ${dropped.join("; ")}`,
    });
  }
  return list;
}
