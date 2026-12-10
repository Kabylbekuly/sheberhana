import { z } from "zod";
import { AutoplayUntilSchema } from "@sheberhana/shared";
import { Pid, p } from "../tool-helpers.ts";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: автоплей проекта со сроком (REST PUT /api/projects/:pid/autoplay). */
export const tools: McpTool[] = [
  {
    name: "set_autoplay",
    title: "Автоплей проекта",
    description:
      "Включить или выключить автоплей проекта (исполнители сами берут задачи). until — до какого момента держать включённым: " +
      "ISO 8601 с Z или смещением часового пояса (2026-12-10T22:00:00+05:00; голое время и дата без пояса не принимаются) " +
      "или литерал evening (до вечера, как в «Осмотре»). Срок должен быть в будущем. Без until включение бессрочное; " +
      "enabled:false вместе с until нельзя. По сроку автоплей выключается сам (не позднее минуты), уже идущая задача не обрывается. " +
      "Повторное включение заменяет срок. Нужен ключ уровня manage.",
    input: Pid.extend({
      enabled: z.boolean().describe("true — включить, false — выключить"),
      until: AutoplayUntilSchema.optional().describe("ISO 8601 с Z или смещением либо evening; только при enabled: true"),
    }).refine((v) => v.enabled || v.until === undefined, { message: "until нельзя вместе с enabled:false", path: ["until"] }),
    call: (a) => ({
      method: "PUT",
      url: `${p(a)}/autoplay`,
      body: { enabled: a.enabled, ...(a.until !== undefined ? { until: a.until } : {}) },
    }),
  },
];
