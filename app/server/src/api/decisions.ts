import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateDecisionSchema,
  DecisionStatusSchema,
  SupersedeDecisionSchema,
  UpdateDecisionSchema,
  decisionLabel,
} from "@sheberhana/shared";
import type { Decision, DecisionStatus } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getDecision, insertDecision, listDecisions, updateDecision } from "../db/decisions.ts";
import type { DecisionPatch } from "../db/decisions.ts";
import { getProject } from "../db/projects.ts";
import { withTx } from "../db/tx.ts";
import { decisionTouches } from "../decisions/prompt.ts";
import { subscribeDecisionProposals } from "../decisions/propose.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts): маршруты и подписка на шину для предложений. */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerDecisions(app, { db: ctx.db });
  const off = subscribeDecisionProposals({ db: ctx.db, bus: ctx.bus, log: (msg) => app.log.warn(msg) });
  app.addHook("onClose", async () => off());
}

type P = { Params: { pid: string }; Querystring: { status?: unknown; path?: unknown } };
type PN = { Params: { pid: string; num: string } };

/**
 * Решения проекта (ADR): /api/projects/:pid/decisions. :num — номер N из ADR-N.
 * Список — новые первыми, фильтры ?status=accepted,proposed и ?path=<путь> (решения, чей scope его касается, и решения на весь проект).
 *
 * Кто владелец, решает сервер по аутентификации запроса, а не поле тела: /api пускает только токен владельца, куку
 * сайта и сессию телефона владельца (app.ts, onRequest). Запись решений с телефона закрыта — этих путей нет в
 * PHONE_WRITE_ALLOW (token.ts); чтение открыто намеренно, как доска и БЗ. Агенты сюда не доходят: токен агента
 * действует только на одноразовой доске запуска (engines/*: startBoard), личный ключ MCP — только на /mcp, а
 * инструментов решений у MCP нет. Поэтому accept/reject/supersede — действия владельца; агенты и сервис лишь
 * предлагают (proposed: decisions/propose.ts и POST).
 */
export function registerDecisions(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function num(raw: string): number {
    const m = /^(?:ADR-)?(\d+)$/i.exec(raw);
    const n = m ? Number(m[1]) : NaN;
    return Number.isSafeInteger(n) ? n : NaN;
  }

  function decision(pid: number, raw: string): Decision {
    const n = num(raw);
    const d = Number.isNaN(n) ? undefined : getDecision(db, pid, n);
    if (!d) throw new BoardError("not_found", `Решение ${raw} не найдено`);
    return d;
  }

  function audit(req: FastifyRequest, action: string, d: Decision, details: Record<string, unknown> = {}): void {
    setAuditMeta(req, { action, target: decisionLabel(d), project_id: d.project_id, details: { title: d.title, ...details } });
  }

  /** Параметр запроса одной строкой: повтор (?x=a&x=b) Fastify отдаёт массивом — это 400, а не 500 на trim. */
  function single(name: string, raw: unknown): string | undefined {
    if (raw === undefined || typeof raw === "string") return raw;
    throw new BoardError("bad_request", `Параметр ${name} задаётся один раз (статусы — через запятую)`);
  }

  function statuses(raw: string | undefined): DecisionStatus[] | undefined {
    if (raw === undefined || raw.trim() === "") return undefined;
    return raw.split(",").map((s) => {
      const r = DecisionStatusSchema.safeParse(s.trim());
      if (!r.success) throw new BoardError("bad_request", `Неверный статус решения: ${s.trim()}`);
      return r.data;
    });
  }

  app.get<P>("/api/projects/:pid/decisions", async (req) => {
    const pid = projectId(req.params.pid);
    const status = statuses(single("status", req.query.status));
    const list = listDecisions(db, pid, status ? { status } : {});
    const p = single("path", req.query.path)?.trim();
    return p ? list.filter((d) => decisionTouches(d, [p])) : list;
  });

  app.get<PN>("/api/projects/:pid/decisions/:num", async (req) => decision(projectId(req.params.pid), req.params.num));

  // Создание — всегда предложение (proposed, источник manual): статус, источник и автора тело запроса не задаёт.
  // Принятое решение получается только отдельным действием accept.
  app.post<P>("/api/projects/:pid/decisions", async (req, reply) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(CreateDecisionSchema, req.body);
    const created = insertDecision(db, {
      project_id: pid,
      title: data.title,
      status: "proposed",
      ...(data.context !== undefined ? { context: data.context } : {}),
      ...(data.decision !== undefined ? { decision: data.decision } : {}),
      ...(data.alternatives !== undefined ? { alternatives: data.alternatives } : {}),
      ...(data.consequences !== undefined ? { consequences: data.consequences } : {}),
      ...(data.scope !== undefined ? { scope: data.scope } : {}),
      source_kind: "manual",
      author: "owner",
      time: nowSecond(),
    });
    audit(req, "decision.create", created, { status: created.status });
    reply.code(201);
    return created;
  });

  app.patch<PN>("/api/projects/:pid/decisions/:num", async (req) => {
    const d = decision(projectId(req.params.pid), req.params.num);
    const data = parseBody(UpdateDecisionSchema, req.body);
    const patch: DecisionPatch = {};
    for (const k of ["title", "context", "decision", "alternatives", "consequences", "scope"] as const) {
      if (data[k] !== undefined) (patch as Record<string, unknown>)[k] = data[k];
    }    const next = updateDecision(db, d.project_id, d.num, patch)!;
    audit(req, "decision.update", next, { fields: Object.keys(patch) });
    return next;
  });

  /** Смена статуса: только из ожидаемых, иначе conflict. */
  function decide(req: FastifyRequest, d: Decision, to: "accepted" | "rejected", from: DecisionStatus[]): Decision {
    if (!from.includes(d.status)) {
      throw new BoardError("conflict", `${decisionLabel(d)} в статусе «${d.status}» — ${to === "accepted" ? "принять" : "отклонить"} нельзя`);
    }
    const next = updateDecision(db, d.project_id, d.num, { status: to, decided: nowSecond() })!;
    audit(req, to === "accepted" ? "decision.accept" : "decision.reject", next, { from: d.status });
    return next;
  }

  app.post<PN>("/api/projects/:pid/decisions/:num/accept", async (req) =>
    decide(req, decision(projectId(req.params.pid), req.params.num), "accepted", ["proposed", "rejected"]),
  );

  app.post<PN>("/api/projects/:pid/decisions/:num/reject", async (req) =>
    decide(req, decision(projectId(req.params.pid), req.params.num), "rejected", ["proposed", "accepted"]),
  );

  // старое → superseded со ссылкой на новое; новое, если оно ещё предложение, — принимается
  app.post<PN>("/api/projects/:pid/decisions/:num/supersede", async (req) => {
    const pid = projectId(req.params.pid);
    const old = decision(pid, req.params.num);
    const { by } = parseBody(SupersedeDecisionSchema, req.body);
    if (by === old.num) throw new BoardError("bad_request", `${decisionLabel(old)} не может заменить само себя`);
    const repl = getDecision(db, pid, by);
    if (!repl) throw new BoardError("not_found", `Решение ADR-${by} не найдено`);
    if (old.status !== "accepted") throw new BoardError("conflict", `${decisionLabel(old)} в статусе «${old.status}» — заменить можно только принятое`);
    if (repl.status === "rejected" || repl.status === "superseded") {
      throw new BoardError("conflict", `${decisionLabel(repl)} в статусе «${repl.status}» — им заменить нельзя`);
    }
    const time = nowSecond();
    const next = withTx(db, () => {
      if (repl.status === "proposed") updateDecision(db, pid, repl.num, { status: "accepted", decided: time });
      return updateDecision(db, pid, old.num, { status: "superseded", superseded_by: repl.num, decided: time })!;
    });
    audit(req, "decision.supersede", next, { by: decisionLabel(repl) });
    return next;
  });
}
