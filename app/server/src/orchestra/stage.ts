import type { DatabaseSync } from "node:sqlite";
import type { Orchestra, OrchestraBuild, OrchestraMessage, OrchestraStage } from "@sheberhana/shared";
import { phaseOfChat } from "./rounds.ts";
import { isTeamApproved } from "./team.ts";

/**
 * Этап оркестра для полосы сверху: команда → что нужно → как сделать → итог → рой → отчёт.
 * Пока команда не одобрена — `team`; `summary`/`approved` — `summary`; `swarm` — `swarm`; `done` — `report`;
 * остальные статусы (идёт, пауза, сбой, остановлен) — часть чата по сообщениям.
 */
export function orchestraStage(db: DatabaseSync, o: Orchestra, build: OrchestraBuild, messages: OrchestraMessage[]): OrchestraStage {
  if (o.status === "done") return o.kind === "idea" ? "summary" : "report";
  if (o.status === "swarm") return "swarm";
  if (o.status === "summary" || o.status === "approved") return "summary";
  if (!isTeamApproved(db, build)) return "team";
  if (o.kind === "idea") return "need";
  return phaseOfChat(messages);
}
