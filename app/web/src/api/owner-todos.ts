import { OwnerTodoSchema } from "@sheberhana/shared";
import type { OwnerTodo } from "@sheberhana/shared";
import { list, request } from "./client.ts";

// «Дела владельца» (SPR-72): дела, которые автопилот пауз оставляет владельцу в реальном мире.

export const listOwnerTodos = (project?: number): Promise<OwnerTodo[]> => {
  const q = ["open=1"];
  if (project !== undefined) q.push(`project=${project}`);
  return request(list(OwnerTodoSchema), "GET", `/api/owner-todos?${q.join("&")}`);
};

export const doneOwnerTodo = (id: number): Promise<OwnerTodo> =>
  request(OwnerTodoSchema, "POST", `/api/owner-todos/${id}/done`);

export const ownerTodosKeys = {
  ownerTodos: (project?: number) => ["owner-todos", project ?? null] as const,
};
