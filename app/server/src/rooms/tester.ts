import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { topicCode } from "@sheberhana/shared";
import type { ServerEvent, Topic } from "@sheberhana/shared";
import { SHOT_PREFIX, listAttachments } from "../core/attachments.ts";
import type { EventBus } from "../core/bus.ts";
import { getSetting, setSetting } from "../db/settings.ts";
import { addMessage, getRoom, getTopic } from "../db/rooms.ts";
import type { ExtraAgentAction } from "./agent-actions.ts";
import type { RoomAgentCall, RoomAgentResult } from "./agent.ts";
import { dutyAgent } from "./dispatch.ts";

// Агент-тестировщик в цикле обращения (docs/TEAM-CHAT.md, этап 2 «Агенты в цикле»; SPR-50-SERVER-ROOM_TESTER_AGENT):
// обращение ушло на перепроверку (retest), у комнаты включён тестировщик и есть дежурный агент роли tester →
// один ход агента: по обращению и итогу задач он проверяет исправление и действием retest_verdict пишет в тему
// «что проверил, снимок, ✓/✗». Это предложение: статус темы и счётчик попыток не меняются — обращение закрывает
// человек кнопкой (или владелец), ✗ агента не идёт в две ✗ эскалации. Расход — общий потолок чата (agent-limits.ts).
// Настройка — строка settings `room_tester:<room_id>` = "1"; нет строки — выключено.

type Row = Record<string, unknown>;

const settingKey = (roomId: number) => `room_tester:${roomId}`;

/** Включён ли тестировщик у комнаты (по умолчанию — нет). */
export function testerEnabled(db: DatabaseSync, roomId: number): boolean {
  return getSetting(db, settingKey(roomId)) === "1";
}

export function setTesterEnabled(db: DatabaseSync, roomId: number, on: boolean): void {
  setSetting(db, settingKey(roomId), on ? "1" : "0");
}

/** Первая строка сообщения-вывода тестировщика. */
export const TESTER_VERDICT_MARK = "перепроверка тестировщика:";
/** Что пишет тестировщик, когда снимков экрана нет. */
export const NO_SHOTS = "снимков нет, проверено по коду и тестам";

const ITOG_MAX = 3000;

/** Снимок экрана задачи обращения (вложение `снимок-…png`). */
export interface TesterShot {
  task_id: string;
  name: string;
  url: string;
}

/** Ключ снимка в действии агента: `<ID задачи>/<имя файла>` (имена снимков у задач совпадают). */
export const shotKey = (s: Pick<TesterShot, "task_id" | "name">) => `${s.task_id}/${s.name}`;

export interface TesterVerdict {
  ok: boolean;
  checked: string;
  what: string;
  snapshot?: string | undefined;
}

/** Текст вывода: отметка ✓/✗, что проверено, снимок (или «снимков нет…»), что не так, и что это лишь предложение. */
export function formatTesterVerdict(v: TesterVerdict, shots: readonly TesterShot[]): string {
  const shot = v.snapshot === undefined ? undefined : shots.find((s) => shotKey(s) === v.snapshot);
  const lines = [`${TESTER_VERDICT_MARK} ${v.ok ? "✓" : "✗"}`, `Проверено: ${v.checked}`];
  if (shot) lines.push(`Снимок: ${shot.name} (${shot.task_id}) — ${shot.url}`);
  else if (shots.length === 0) lines.push(`Снимки: ${NO_SHOTS}.`);
  else lines.push(`Снимки задач: ${shots.slice(0, 4).map((s) => shotKey(s)).join(", ")}${shots.length > 4 ? " …" : ""}`);
  if (!v.ok) lines.push(`Что не так: ${v.what}`);
  lines.push("Это вывод агента, а не закрытие: результат перепроверки отмечает человек (или владелец).");
  return lines.join("\n");
}

const VerdictSchema = z
  .object({
    type: z.literal("retest_verdict"),
    ok: z.boolean(),
    checked: z.string().trim().min(1).max(3000),
    what: z.string().trim().max(2000).default(""),
    snapshot: z.string().trim().min(1).max(300).optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.ok && v.what === "") ctx.addIssue({ code: "custom", path: ["what"], message: "при ✗ нужно описать, что не так" });
  });

/** Действие хода тестировщика: вывод перепроверки сообщением-действием; тему не двигает. */
export function retestVerdictAction(shots: readonly TesterShot[]): ExtraAgentAction {
  return {
    type: "retest_verdict",
    help:
      '{"type":"retest_verdict","ok":true|false,"checked":"что и как проверено","what":"что не так (обязательно при ok=false)","snapshot":"<ID задачи>/<имя снимка> (необязательно)"}' +
      " — вывод перепроверки в тему; обращение не закрывает и попыткой не считается",
    allowed: (role, topic) => role === "tester" && topic?.kind === "case" && topic.status === "retest",
    run(ctx, raw) {
      const parsed = VerdictSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`неверные поля — ${issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "не по схеме"}`);
      }
      const v = parsed.data;
      if (v.snapshot !== undefined && !shots.some((s) => shotKey(s) === v.snapshot)) {
        throw new Error(`снимка «${v.snapshot.slice(0, 100)}» нет среди вложений задач обращения`);
      }
      const text = formatTesterVerdict(v, shots);
      return [
        addMessage(ctx.db, ctx.actor, { room_id: ctx.room_id, topic_id: ctx.topic?.id ?? null, author_role: ctx.role, text, kind: "action", run_id: ctx.run_id, time: ctx.time }),
      ];
    },
  };
}

// ── что тестировщик видит в файле треда

interface CaseTaskRow {
  id: string;
  title: string;
  status: string;
  merged: string | null;
  body: string;
}

function caseTasks(db: DatabaseSync, topicId: number): CaseTaskRow[] {
  const rows = db.prepare("SELECT id, title, status, merged, body FROM tasks WHERE topic_id = ? AND status != 'old' ORDER BY created, id").all(topicId) as Row[];
  return rows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    status: String(r.status),
    merged: r.merged === null || r.merged === undefined || String(r.merged) === "" ? null : String(r.merged),
    body: typeof r.body === "string" ? r.body : "",
  }));
}

/** Раздел «## Итог» тела задачи без комментариев; нет или пуст — "". */
export function taskSummary(body: string): string {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const start = lines.findIndex((l) => /^##\s+Итог\s*$/.test(l.trim()));
  if (start < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    out.push(l);
  }
  const s = out.join("\n").trim();
  if (s.length <= ITOG_MAX) return s;
  // не разрываем суррогатную пару (эмодзи) на границе
  const cut = /[\uD800-\uDBFF]/.test(s.charAt(ITOG_MAX - 1)) ? ITOG_MAX - 1 : ITOG_MAX;
  return `${s.slice(0, cut)}…`;
}

/** Снимки экрана задач обращения (вложения `снимок-*.png`); нет папки файлов — пусто. */
export async function caseShots(db: DatabaseSync, projectId: number, topicId: number, filesDir: string | undefined): Promise<TesterShot[]> {
  if (!filesDir) return [];
  const out: TesterShot[] = [];
  for (const t of caseTasks(db, topicId)) {
    for (const a of await listAttachments(filesDir, projectId, t.id)) {
      if (a.name.startsWith(SHOT_PREFIX) && a.name.endsWith(".png")) out.push({ task_id: t.id, name: a.name, url: a.url });
    }
  }
  return out;
}

/** Разделы файла треда для тестировщика: задачи обращения с их итогом и снимки (данные — их цитирует writeThreadFile). */
export function testerSections(db: DatabaseSync, topic: Topic, shots: readonly TesterShot[]): { title: string; text: string }[] {
  const tasks = caseTasks(db, topic.id);
  const taskText =
    tasks.length === 0
      ? "(у обращения нет задач)"
      : tasks
          .map((t) => {
            const head = `${t.id} «${t.title}» — ${t.status}${t.merged ? `, коммит ${t.merged.slice(0, 10)}` : ""}`;
            const sum = taskSummary(t.body);
            return `${head}\nИтог: ${sum === "" ? "(не заполнен)" : sum}`;
          })
          .join("\n\n");
  const shotText = shots.length === 0 ? NO_SHOTS : shots.map((s) => `${shotKey(s)} — ${s.url}`).join("\n");
  return [
    { title: "Задачи обращения и их итог", text: taskText },
    { title: "Снимки экрана задач", text: shotText },
  ];
}

/** id последнего системного «статус: … → retest» в теме (0 — такого не было): отметка захода в перепроверку. */
export function retestMark(db: DatabaseSync, topicId: number): number {
  return Number(
    (
      db
        .prepare("SELECT COALESCE(MAX(id), 0) AS n FROM room_messages WHERE topic_id = ? AND author = 'system' AND kind = 'system' AND text LIKE 'статус: % → retest%'")
        .get(topicId) as Row
    ).n,
  );
}

/**
 * Проверял ли уже тестировщик это попадание в retest: после последнего «статус: … → retest» есть сообщение агента
 * в роли tester или системное сообщение его хода (сбой, потолок, пауза). Без такого перехода — с начала темы.
 */
export function testerAlreadyRan(db: DatabaseSync, topicId: number): boolean {
  const since = retestMark(db, topicId);
  return !!db
    .prepare("SELECT 1 FROM room_messages WHERE topic_id = ? AND id > ? AND author_role = 'tester' AND (author LIKE 'agent:%' OR author = 'system') LIMIT 1")
    .get(topicId, since);
}

// ── наблюдатель

/** Ход агента с действием вывода и разделами треда тестировщика (в сервисе — roomAgentTurn поверх общих зависимостей). */
export type TesterTurn = (
  call: RoomAgentCall,
  extra: { extraActions: ExtraAgentAction[]; threadSections: (topic: Topic) => { title: string; text: string }[] },
) => Promise<RoomAgentResult>;

export interface TesterDeps {
  db: DatabaseSync;
  bus: EventBus;
  turn: TesterTurn;
  /** Папка вложений задач (`<SHEBERHANA_HOME>/files`): оттуда снимки до/после. */
  filesDir?: string | undefined;
  log?: ((line: string) => void) | undefined;
}

export interface TesterWatch {
  /** Позвать тестировщика на тему, если всё сходится; true — ход начат. */
  consider(topicId: number): boolean;
  /** Обещание: все начатые ходы закончились. */
  idle(): Promise<void>;
  stop(): void;
}

/** Слушает room.topic: обращение в retest → ход тестировщика (настройка комнаты, дежурный агент, ещё не проверял). */
export function startTester(deps: TesterDeps): TesterWatch {
  const { db, bus } = deps;
  const inflight = new Map<number, Promise<void>>();
  let stopped = false;

  // Ход по теме один. Если за время хода тема заново ушла в retest (отметка сменилась), по окончании хода
  // зовём тестировщика снова и без проверки «уже проверял»: вывод прошлого хода относился к прошлому заходу.
  function consider(topicId: number, fresh = false): boolean {
    if (stopped || inflight.has(topicId)) return false;
    const topic = getTopic(db, topicId);
    if (!topic || topic.kind !== "case" || topic.status !== "retest") return false;
    const room = getRoom(db, topic.room_id);
    if (!room || !testerEnabled(db, room.id)) return false;
    const duty = dutyAgent(db, room.id, "tester");
    if (!duty || duty.agent_id === null) return false;
    if (!fresh && testerAlreadyRan(db, topic.id)) return false;
    const agentId = duty.agent_id;
    const code = topicCode(topic);
    const mark = retestMark(db, topic.id);
    const job = (async () => {
      try {
        const shots = await caseShots(db, room.project_id, topic.id, deps.filesDir);
        const reason =
          `перепроверка ${code}: все задачи обращения выполнены. Проверь исправление по описанию обращения и итогу задач ` +
          "(раздел треда «Задачи обращения и их итог»); предпросмотр задачи после слияния свёрнут — рабочая папка хода на основной ветке. " +
          `Вывод дай действием retest_verdict (✓ или ✗ с тем, что не так); ${shots.length === 0 ? `снимков нет — так и напиши: «${NO_SHOTS}»` : "сошлись на снимок из раздела «Снимки экрана задач»"}. ` +
          "Обращение не закрывай: решение за человеком.";
        await deps.turn(
          { room_id: room.id, topic_id: topic.id, role: "tester", agent_id: agentId, reason },
          { extraActions: [retestVerdictAction(shots)], threadSections: (t) => testerSections(db, t, shots) },
        );
      } catch (e) {
        deps.log?.(`тестировщик ${code}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        inflight.delete(topicId);
      }
      try {
        if (retestMark(db, topicId) !== mark) consider(topicId, true);
      } catch (e) {
        deps.log?.(`тестировщик ${code}: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    inflight.set(topicId, job);
    return true;
  }

  const off = bus.on((e: ServerEvent) => {
    if (e.type !== "room.topic" || e.topic.kind !== "case" || e.topic.status !== "retest") return;
    try {
      consider(e.topic.id);
    } catch (err) {
      deps.log?.(`тестировщик: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return {
    consider,
    idle: async () => {
      while (inflight.size > 0) await Promise.all([...inflight.values()]);
    },
    stop() {
      stopped = true;
      off();
    },
  };
}
