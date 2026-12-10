import { AutoplayStateSchema } from "@sheberhana/shared";
import type { AutoplayState, AutoplayUpdate } from "@sheberhana/shared";
import { P, request } from "./client.ts";

// --- автоплей проекта со сроком (GET/PUT /api/projects/:pid/autoplay)

export const getAutoplay = (pid: number): Promise<AutoplayState> =>
  request(AutoplayStateSchema, "GET", `${P(pid)}/autoplay`);

export const setAutoplay = (pid: number, body: AutoplayUpdate): Promise<AutoplayState> =>
  request(AutoplayStateSchema, "PUT", `${P(pid)}/autoplay`, body);

/** Свой ключ состояния автоплея; карточку и список проектов обновляют qk.project / qk.projects. */
export const autoplayKeys = {
  autoplay: (pid: number) => ["autoplay", pid] as const,
};
