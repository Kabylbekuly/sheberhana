import { z } from "zod";
import type { McpTool } from "../tool-helpers.ts";

/** Инструменты MCP: «Осмотр» — что сейчас важно. */
export const tools: McpTool[] = [
  {
    name: "look_around",
    title: "Что сейчас важно",
    description:
      "«Осмотр» фабрики: до трёх предложений по важности — что стоит сделать сейчас (невлитые задачи, паузы дольше суток, " +
      "простой очереди, выключенный автоплей или автопилот, предохранитель, лимиты подписок, долгие ответы службы, конфликты веток). " +
      "У каждого: title, why (почему, с цифрами), ask (действие кнопкой), action. Нажимает кнопку только владелец на сайте.",
    input: z.object({}),
    call: () => ({ method: "GET", url: "/api/look-around" }),
    shape: (body) => {
      const b = body as { last_run?: { at?: string } | null; suggestions?: { title: string; why: string; ask: string; project_name: string; task_id: string | null }[] };
      return {
        last_run: b.last_run?.at ?? null,
        suggestions: (b.suggestions ?? []).map((s) => ({ title: s.title, why: s.why, ask: s.ask, project: s.project_name, task_id: s.task_id })),
      };
    },
  },
];
