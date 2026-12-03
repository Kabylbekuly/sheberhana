import type { DatabaseSync } from "node:sqlite";
import { STARS_MEANING } from "@sheberhana/shared";
import type { TaskRating } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { upsertRating } from "../db/ratings.ts";
import type { EngineSession } from "../engines/types.ts";

// Звёзды проверяющего: `sheber approve <ID> <имя> ["текст"] [звёзды]` и `POST .../approve {stars}`.

type Answer = { ok: boolean; message: string };

/** Сессия, умеющая одобрить со звёздами (её даёт исполнитель, runner/worker.ts). */
export interface StarsSession extends EngineSession {
  approveStars(text: string | undefined, stars: number): Promise<Answer>;
}

function hasStars(s: EngineSession): s is StarsSession {
  return typeof (s as Partial<StarsSession>).approveStars === "function";
}

/** Строка звёзд из команды доски: пусто — нет звёзд; 1–5 — число; иначе — ошибка. */
export function parseStars(raw: string | null | undefined): number | undefined | "bad" {
  const s = (raw ?? "").trim();
  if (s === "") return undefined;
  return /^[1-5]$/.test(s) ? Number(s) : "bad";
}

/** Команда approve доски модели: со звёздами — через approveStars, без — как раньше. */
export function boardApprove(s: EngineSession, text: string, starsRaw: string | null): Promise<Answer> {
  const stars = parseStars(starsRaw);
  if (stars === "bad") return Promise.resolve({ ok: false, message: "approve: звёзды — целое число от 1 до 5" });
  const t = text.trim() ? text : undefined;
  if (stars !== undefined && hasStars(s)) return s.approveStars(t, stars);
  return s.approve(t);
}

/** Оценка проверяющего при одобрении. */
export function recordReviewerStars(
  db: DatabaseSync,
  r: { project_id: number; task_id: string; agent: string; stars: number; text?: string },
): TaskRating {
  return upsertRating(db, {
    project_id: r.project_id,
    task_id: r.task_id,
    by_kind: "reviewer",
    by_name: r.agent,
    stars: r.stars,
    text: r.text ?? "",
    time: nowSecond(),
  });
}

/** Сессия со звёздами поверх обычной: одобрение прошло — пишется оценка проверяющего. */
export function withStars(
  base: EngineSession,
  db: DatabaseSync,
  ctx: { project_id: number; task_id: string; agent: string },
): StarsSession {
  return {
    ...base,
    async approveStars(text, stars) {
      const res = await base.approve(text);
      if (res.ok) {
        recordReviewerStars(db, { ...ctx, stars, ...(text !== undefined ? { text } : {}) });
        return { ok: true, message: `${res.message}, звёзды: ${stars}` };
      }
      return res;
    },
  };
}

/** Строки подсказки проверяющему о звёздах; sheber — команда доски. */
export function starsHelp(sheber: string, id: string, agent: string): string[] {
  return [
    `   звёзды (необязательно, последним аргументом): ${sheber} approve ${id} ${agent} "коротко почему" 4`,
    `   что значат звёзды: ${([5, 4, 3, 2, 1] as const).map((n) => `${n} — ${STARS_MEANING[n]}`).join("; ")}.`,
  ];
}
