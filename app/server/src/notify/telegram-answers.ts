import type { DatabaseSync } from "node:sqlite";
import type { MergeResult } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { nowSecond } from "../core/time.ts";
import { upsertRating } from "../db/ratings.ts";
import { getTask } from "../db/tasks.ts";
import { confidentChoice, pct } from "../routing/jev.ts";
import type { JevClient } from "../routing/jev.ts";
import * as api from "./telegram-api.ts";
import { scrubToken } from "./telegram-api.ts";
import type { TgCallbackQuery, TgMessage, TgVoice } from "./telegram-api.ts";
import { questionOptions } from "./telegram-text.ts";
import {
  MAX_VOICE_DURATION_SEC,
  VOICE_NOT_CONFIGURED,
  VOICE_TOO_LONG,
  detectVoiceTools,
  isVoiceConfigured,
  transcribeVoice,
} from "./voice.ts";
import type { VoiceOptions } from "./voice.ts";

// Ответы владельца из Telegram: текстом (с подбором варианта через Jev), голосом (whisper)
// и нажатия кнопок под вопросами и сообщениями «готово к приёмке».

/** Причина паузы, поставленной кнопкой «На паузу». */
export const TG_HOLD_REASON = "поставлена на паузу владельцем из Telegram";

/** Ниже этой уверенности ответ текстом не считается выбором варианта и идёт заметкой. */
const JEV_OPTION_MIN_CONFIDENCE = 0.7;

export type TaskRef = { project_id: number; task_id: string };
export type MsgRef = TaskRef & { message_id: number };
type Outcome = { toast: string; mark?: string };

export interface TelegramAnswersDeps {
  db: DatabaseSync;
  board: Board;
  fetchFn: typeof fetch;
  now: () => Date;
  voice?: VoiceOptions | undefined;
  merge?: ((projectId: number, id: string) => Promise<MergeResult>) | undefined;
  jev?: JevClient | undefined;
  readToken: () => string | null;
  load: () => { chat_id: number | null; questions: MsgRef[]; ready: MsgRef[] };
  setError: (err: unknown, token: string | null, where: string) => string;
  quiet: (token: string, where: string, p: Promise<unknown>) => Promise<void>;
  reply: (token: string, chatId: number, text: string, replyTo?: number) => Promise<void>;
}

export interface TelegramAnswers {
  answerQuestion(token: string, chatId: number, msg: TgMessage, q: TaskRef): Promise<void>;
  handleCallback(cb: TgCallbackQuery): Promise<void>;
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const notFound = (q: TaskRef): Outcome => ({ toast: `Задача ${q.task_id} не найдена.`, mark: `⚠️ Задача ${q.task_id} не найдена.` });

export function createTelegramAnswers(deps: TelegramAnswersDeps): TelegramAnswers {
  const { db, board, fetchFn, now, readToken, load, setError, quiet, reply } = deps;

  // Ответ текстом на вопрос с вариантами: Jev выбирает вариант или «другое». Уверенно — как нажатие кнопки.
  async function pickOption(q: TaskRef, replyText: string): Promise<{ option: number; label: string; confidence: number } | null> {
    if (!deps.jev) return null;
    const options = questionOptions(db, q.project_id, q.task_id);
    if (options.length === 0) return null;
    const criteria: Record<string, string> = {};
    options.forEach((o, i) => (criteria[`option_${i + 1}`] = o));
    criteria.other = "Ответ не выбирает ни один из вариантов: свой ответ, вопрос, уточнение или несколько вариантов сразу.";
    const row = db.prepare("SELECT question FROM task_questions WHERE project_id = ? AND task_id = ?").get(q.project_id, q.task_id) as
      | { question: string }
      | undefined;
    const question = row?.question ?? "";
    const answers = await deps.jev.ask(
      { question, options, reply: replyText },
      {
        option: {
          type: "choice",
          instructions: "Владелец ответил агенту своими словами на вопрос с вариантами. Какой вариант он выбрал?",
          criteria,
        },
      },
    );
    const c = confidentChoice(answers?.option, JEV_OPTION_MIN_CONFIDENCE);
    const m = c ? /^option_(\d+)$/.exec(c.choice) : null;
    if (!c || !m) return null;
    const option = Number(m[1]);
    return { option, label: options[option - 1]!, confidence: c.confidence };
  }

  async function recordAnswer(
    token: string,
    chatId: number,
    replyTo: number,
    q: TaskRef,
    noteText: string,
    transcript?: string,
  ): Promise<void> {
    const task = getTask(db, q.project_id, q.task_id);
    if (!task) {
      await reply(token, chatId, `Задача ${q.task_id} не найдена.`, replyTo);
      return;
    }
    const prefix = transcript !== undefined ? `Расшифровка: «${transcript}»\n` : "";
    if (task.status === "hold") {
      const picked = await pickOption(q, transcript ?? noteText);
      if (picked) {
        try {
          board.note(
            q.project_id,
            q.task_id,
            "sheber",
            `ответ из Telegram понят как вариант ${picked.option}: оценка Jev, уверенность ${pct(picked.confidence)}`,
          );
          board.answer(q.project_id, q.task_id, { option: picked.option, text: noteText });
          await reply(
            token,
            chatId,
            `${prefix}Понял как вариант ${picked.option}: ${picked.label}. Ответ записан в журнал ${q.task_id}, задача снята с паузы.`,
            replyTo,
          );
          return;
        } catch {
          // задачу успели снять с паузы или поменять вопрос — запишем ответ заметкой, как без Jev
        }
      }
    }
    board.note(q.project_id, q.task_id, "owner", noteText);
    if (task.status === "hold") {
      board.resume(q.project_id, q.task_id);
      await reply(token, chatId, `${prefix}Ответ записан в журнал ${q.task_id}, задача снята с паузы.`, replyTo);
    } else {
      await reply(token, chatId, `${prefix}Ответ записан в журнал ${q.task_id}; задача уже не на паузе.`, replyTo);
    }
  }

  async function answerVoice(
    token: string,
    chatId: number,
    msg: TgMessage,
    voice: TgVoice,
    q: TaskRef,
  ): Promise<void> {
    if (!getTask(db, q.project_id, q.task_id)) {
      await reply(token, chatId, `Задача ${q.task_id} не найдена.`, msg.message_id);
      return;
    }
    if (voice.duration > MAX_VOICE_DURATION_SEC) {
      await reply(token, chatId, VOICE_TOO_LONG, msg.message_id);
      return;
    }
    const voiceOpts = deps.voice ?? {};
    const tools = voiceOpts.detectTools ? voiceOpts.detectTools() : detectVoiceTools(voiceOpts.envPath);
    if (!isVoiceConfigured(tools)) {
      await reply(token, chatId, VOICE_NOT_CONFIGURED, msg.message_id);
      return;
    }
    let downloaded: { audio: Buffer; ext: string };
    try {
      downloaded = await api.downloadVoice(fetchFn, token, voice);
    } catch (err) {
      setError(err, token, "голосовое");
      await reply(token, chatId, "Не удалось скачать голосовое сообщение.", msg.message_id);
      return;
    }
    const res = await transcribeVoice(
      { audio: downloaded.audio, ext: downloaded.ext, durationSec: voice.duration },
      { ...voiceOpts, detectTools: () => tools },
    );
    if (!res.ok) {
      if (res.reason === "error") setError(res.message, token, "голосовое");
      await reply(token, chatId, scrubToken(res.message, token), msg.message_id);
      return;
    }
    await recordAnswer(token, chatId, msg.message_id, q, `${res.text} (голосом)`, res.text);
  }

  async function answerQuestion(token: string, chatId: number, msg: TgMessage, q: TaskRef): Promise<void> {
    const text = (msg.text ?? "").trim();
    if (text !== "") {
      await recordAnswer(token, chatId, msg.message_id, q, text);
      return;
    }
    if (msg.voice) {
      await answerVoice(token, chatId, msg, msg.voice, q);
      return;
    }
    await reply(token, chatId, "Нужен текстовый или голосовой ответ.", msg.message_id);
  }

  // ---- нажатия кнопок ----

  function onAnswerButton(q: TaskRef, option: number): Outcome {
    const task = getTask(db, q.project_id, q.task_id);
    if (!task) return notFound(q);
    if (task.status !== "hold") return { toast: `${q.task_id} уже не на паузе.`, mark: `ℹ️ ${q.task_id} уже не на паузе — ответ не записан.` };
    const chosen = questionOptions(db, q.project_id, q.task_id)[option - 1];
    try {
      board.answer(q.project_id, q.task_id, { option });
    } catch (err) {
      return { toast: errMessage(err) };
    }
    return {
      toast: "Ответ записан, задача снята с паузы.",
      mark: `✅ Выбран вариант ${option}${chosen ? `: ${chosen}` : ""}. Задача снята с паузы.`,
    };
  }

  async function onMergeButton(q: TaskRef, stars: number): Promise<Outcome> {
    if (!deps.merge) return { toast: "Слияние из Telegram не подключено." };
    const task = getTask(db, q.project_id, q.task_id);
    if (!task) return notFound(q);
    if (task.merged) return { toast: "Уже влита.", mark: `ℹ️ ${q.task_id} уже влита.` };
    if (task.status !== "done") return { toast: `${q.task_id} не закрыта — влить нельзя.`, mark: `ℹ️ ${q.task_id} уже не в done — не влита.` };
    let res: MergeResult;
    try {
      res = await deps.merge(q.project_id, q.task_id);
    } catch (err) {
      return { toast: errMessage(err) };
    }
    if (res.result !== "merged") {
      const why = res.message.split("\n")[0] ?? res.message;
      return res.result === "bounced"
        ? { toast: "Слияние не прошло.", mark: `❌ Слияние не прошло: ${why}` }
        : { toast: "Не влита.", mark: `⚠️ Не влита: ${why}` };
    }
    // оценка владельца — только слитой задаче (как POST .../rating)
    upsertRating(db, {
      project_id: q.project_id,
      task_id: q.task_id,
      by_kind: "owner",
      by_name: "owner",
      stars,
      text: "",
      time: nowSecond(now()),
    });
    return { toast: `Влита, оценка ★${stars}.`, mark: `✅ Влита (${res.message}), оценка владельца ★${stars}.` };
  }

  function onHoldButton(q: TaskRef): Outcome {
    const task = getTask(db, q.project_id, q.task_id);
    if (!task) return notFound(q);
    if (task.merged) return { toast: "Уже влита.", mark: `ℹ️ ${q.task_id} уже влита.` };
    if (task.status === "hold") return { toast: "Уже на паузе.", mark: `ℹ️ ${q.task_id} уже на паузе.` };
    try {
      board.hold(q.project_id, q.task_id, TG_HOLD_REASON, "owner");
    } catch (err) {
      return { toast: errMessage(err) };
    }
    return { toast: "Задача на паузе.", mark: `⏸ ${q.task_id} поставлена на паузу.` };
  }

  async function handleCallback(cb: TgCallbackQuery): Promise<void> {
    const token = readToken();
    if (!token) return;
    const msg = cb.message;
    const st = load();
    // нажатия из чужих чатов молча игнорируются
    if (!msg?.chat || st.chat_id === null || msg.chat.id !== st.chat_id) return;
    const data = cb.data ?? "";
    let out: Outcome = { toast: "Кнопка устарела." };
    const answer = /^a:([1-9])$/.exec(data);
    const merge = /^m:([1-5])$/.exec(data);
    if (answer) {
      const q = st.questions.find((x) => x.message_id === msg.message_id);
      if (q) out = onAnswerButton(q, Number(answer[1]));
    } else if (merge || data === "h") {
      const q = st.ready.find((x) => x.message_id === msg.message_id);
      if (q) out = merge ? await onMergeButton(q, Number(merge[1])) : onHoldButton(q);
    }
    await quiet(token, "ответ на нажатие", api.answerCallback(fetchFn, token, cb.id, out.toast));
    if (out.mark) await quiet(token, "подпись сообщения", api.markMessage(fetchFn, token, msg.chat.id, msg, out.mark));
  }

  return { answerQuestion, handleCallback };
}
