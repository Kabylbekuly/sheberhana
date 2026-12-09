import type { FastifyInstance } from "fastify";
import { OwnerTodoListSchema, OwnerTodoSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { doneOwnerTodo, listOwnerTodos } from "../db/owner-todos.ts";
import { getProject } from "../db/projects.ts";
import type { ApiContext } from "./context.ts";
import { actorOf, actorWho } from "./users.ts";

// «Дела владельца» (SPR-72): отдельный список дел, которые автопилот пауз оставляет владельцу (не задачи доски).
//  - GET /api/owner-todos?project=<id>&open=1 — список (без project — все проекты; open=1 — только незакрытые);
//  - POST /api/owner-todos/:id/done — закрыть дело владельцем (повтор не меняет первую отметку).
// Доступ: людям со своим входом маршрутов нет (нет в auth/permissions.ts — запрет по умолчанию);
// телефону GET открыт по общим правилам token.ts, POST закрыт (нет в PHONE_WRITE_ALLOW).

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db } = ctx;

  app.get<{ Querystring: { project?: string; open?: string } }>("/api/owner-todos", async (req) => {
    const raw = req.query.project;
    let pid: number | undefined;
    if (raw !== undefined && raw !== "") {
      const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n) || !getProject(db, n)) throw new BoardError("not_found", `Проект ${raw} не найден`);
      pid = n;
    }
    const open = req.query.open;
    if (open !== undefined && open !== "" && open !== "0" && open !== "1") {
      throw new BoardError("bad_request", "Неверные поля — open: 0 или 1");
    }
    return OwnerTodoListSchema.parse(listOwnerTodos(db, pid, { open: open === "1" }));
  });

  app.post<{ Params: { id: string } }>("/api/owner-todos/:id/done", async (req) => {
    const raw = req.params.id;
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const todo = Number.isSafeInteger(id) ? doneOwnerTodo(db, id, actorWho(actorOf(req, db))) : undefined;
    if (!todo) throw new BoardError("not_found", `Дело владельца ${raw} не найдено`);
    setAuditMeta(req, { target: `owner-todo:${todo.id}`, details: { project_id: todo.project_id, task_id: todo.task_id } });
    return OwnerTodoSchema.parse(todo);
  });
}
