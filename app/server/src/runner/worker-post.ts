import type { Agent, Task } from "@sheberhana/shared";
import { getTask, getTaskDetail } from "../db/tasks.ts";
import type { EngineDenial, EngineRole } from "../engines/types.ts";
import { fallbackConfigured, moveAlongFallback, moveOnLimit } from "./fallback.ts";
import type { EngineRun } from "./worker-claim.ts";
import { getProject } from "../db/projects.ts";
import { permissionCandidates } from "../core/permission-request.ts";
import { STOPPED, Stop, agentCommands } from "./worker-context.ts";
import type { WorkerCtx } from "./worker-context.ts";
import { charge, limitHit, startFailure } from "./worker-execute.ts";
import { epicAfterDone } from "./epic-worker.ts";
import { pauseByJev } from "./worker-jev.ts";
import { needsVerifier } from "../core/verify-agent.ts";
import { verifyClosed, verifyDue } from "./worker-verify.ts";
export type { WorkerJev } from "./worker-jev.ts";
import type { Launch } from "./worker-execute.ts";

// Разбор итога запуска: переход задачи в review/done/hold, повтор на запасном движке, линзы,
// остановка исполнителя при сбоях старта и лимитах.

/** Запуск кончился на потолке ходов: claude отдаёт в расходе статус error_max_turns. */
export function hitMaxTurns(usage: { status: string } | null | undefined): boolean {
  return usage?.status === "error_max_turns";
}

/** Пояснение к паузе после потолка ходов: какой потолок сработал и что поменять. */
export function maxTurnsReason(maxTurns: number, role: EngineRole): string {
  const saved = role === "worker" ? ", работа в рабочей копии сохранена" : "";
  return `упёрся в потолок ходов (${maxTurns})${saved} — подними max_turns или разрежь задачу`;
}

/** Сбоев старта подряд, после которых исполнитель останавливается (сломанный CLI). */
const START_FAILURES_STOP = 3;

/** Итог запуска исполнителя по задаче id в рабочей копии wt. */
export async function afterWork(ctx: WorkerCtx, id: string, te: EngineRun, wt: string, res: Launch): Promise<void> {
  const { db, board, pid, name, signal, opts } = ctx;
  // Задача всё ещё в работе именно у нас. После done запуск ещё доживает свой хвост; за это время
  // проверяющий может вернуть задачу, а другой исполнитель — взять её снова: тогда она в work, но уже не наша.
  const mineInWork = (t: Task | undefined) => t?.status === "work" && t.owner === name;
  const finishClosed = async () => {
    let fresh = getTask(db, pid, id);
    opts.log(`${id} — исполнитель закончил`);
    // галочка «Проверка другим агентом»: один круг проверки до слияния (worker-verify.ts)
    if (verifyDue(ctx, fresh)) {
      await verifyClosed(ctx, id, te);
      fresh = getTask(db, pid, id);
    }
    if (fresh?.status === "done") {
      await opts.onDone?.(id);
      // подзадача влилась в ветку большой задачи последней — линзы родителя и его слияние
      await epicAfterDone(ctx, id, te.engine);
    }
  };
  if (signal.aborted) {
    if (mineInWork(getTask(db, pid, id))) board.release(pid, id, `исполнитель ${name} остановлен`);
    throw new Stop(STOPPED);
  }
  const limit = limitHit(ctx, te.engine, res, id);
  let cur = getTask(db, pid, id);
  if (limit && mineInWork(cur)) {
    charge(ctx, id, "worker", te.engine, res);
    const moved = await moveOnLimit(ctx, id, te, limit);
    if (!moved && getTask(db, pid, id)?.status === "done") await finishClosed();
    return;
  }
  if (res.exitCode !== 0 && !res.usage && mineInWork(cur)) {
    // движок упал и не вернул ответа модели: задача уходит на другой движок, исполнитель работает дальше;
    // останавливаем его, только если движок не стартует START_FAILURES_STOP раз подряд (сломанный CLI)
    ctx.startFailures++;
    const failure = startFailure(te.engine, res);
    const retry = await moveAlongFallback(ctx, id, te, wt, { kind: "start", text: failure });
    if (retry.moved) {
      opts.log(`${id} → new (${retry.text})`);
    } else if (!mineInWork(getTask(db, pid, id))) {
      // задача уже ушла (done/review/hold/другой исполнитель), пока искали звено — не трогаем
      ctx.startFailures = 0;
      charge(ctx, id, "worker", te.engine, res);
      await finishClosed();
      return;
    } else if (!retry.retried) {
      // по цепочке ещё не ходили и годного звена нет: как раньше — задача в new, исполнитель останавливается; паузы нет
      board.note(pid, id, "sheber", `повтор невозможен: ${retry.text}`);
      board.release(pid, id, failure);
      throw new Stop(`ОШИБКА ЗАПУСКА: ${te.engine} не стартовал (код ${res.exitCode}). ${id} возвращена в new. Останавливаюсь.`);
    } else {
      // цепочка исчерпана — пауза «сбой исполнителя»
      board.note(pid, id, "sheber", `повтор невозможен: ${retry.text}`);
      board.hold(pid, id, failure, "auto");
      opts.log(`${id} → hold (${failure})`);
    }
    if (ctx.startFailures >= START_FAILURES_STOP) {
      throw new Stop(`ОШИБКА ЗАПУСКА: ${te.engine} не стартовал ${ctx.startFailures} раза подряд (код ${res.exitCode}). Останавливаюсь.`);
    }
    return;
  }
  ctx.startFailures = 0;
  charge(ctx, id, "worker", te.engine, res);
  cur = getTask(db, pid, id);
  // сложная задача закрыта с флагом: проверка и слияние ждут линз — запускаем их сами и ждём итога
  if (opts.lenses && cur?.lenses_pending && cur.owner === name && (cur.status === "review" || cur.status === "done")) {
    const r = await opts.lenses.run(pid, id, { engine: te.engine, signal });
    if (r.stopped || signal.aborted) throw new Stop(STOPPED);
    cur = getTask(db, pid, id);
    if (cur?.status === "new" || cur?.status === "hold") opts.log(`${id} → ${cur.status} (линзы нашли замечания)`);
  }
  if (opts.review && cur?.status === "done" && !cur.reviewer && cur.owner === name && !needsVerifier(cur)) {
    board.sendToReview(pid, id);
    cur = getTask(db, pid, id);
  }
  if (mineInWork(cur)) {
    // движок отказал в команде вне списка — вопрос владельцу «Разрешить в проекте?» вместо повтора и Jev
    // потолок ходов при этом не теряется: пояснение — заметкой рядом с вопросом
    if (askPermission(ctx, id, res)) {
      if (hitMaxTurns(res.usage)) board.note(pid, id, "sheber", maxTurnsReason(te.maxTurns, "worker"));
      return;
    }
    // Jev: агент ждёт владельца или сломалось окружение — пауза без повтора и без счёта в неудачи модели
    if (!hitMaxTurns(res.usage) && (await pauseByJev(ctx, id, res))) return;
    if (!mineInWork(getTask(db, pid, id))) {
      await finishClosed();
      return;
    }
    // фраза «завершился, не закрыв задачу» остаётся: по ней считают попытки (routing/escalate.ts, report.ts)
    const turns = hitMaxTurns(res.usage) ? `: ${maxTurnsReason(te.maxTurns, "worker")}` : "";
    const retry = await moveAlongFallback(ctx, id, te, wt, { kind: "quit" });
    if (retry.moved) {
      opts.log(`${id} → new (${retry.text})`);
    } else if (!mineInWork(getTask(db, pid, id))) {
      await finishClosed();
    } else {
      // причина паузы прежняя; «цепочка исчерпана» — отдельной заметкой в журнал
      board.note(pid, id, "sheber", `повтор невозможен: ${retry.text}`);
      board.hold(pid, id, `${name} завершился, не закрыв задачу${turns}`, "auto");
      opts.log(`${id} → hold (не закрыта)`);
    }
  } else {
    // задача закрыта несмотря на отказы или уже на паузе (зацикливание, StuckDetector) — только заметка
    const denied = res.denials ?? [];
    if (denied.length > 0 && cur) board.note(pid, id, "sheber", deniedNote(denied));
    await finishClosed();
  }
}

/** Сколько отказов перечислять в заметке и до скольких символов резать команду. */
export const DENIED_NOTE_MAX = 8;
export const DENIED_NOTE_CHARS = 120;

/** Заметка «движок отказал исполнителю…»: до 8 отказов, команда в одну строку до 120 символов, без имени — «инструмент». */
export function deniedNote(denied: EngineDenial[]): string {
  const list = denied
    .slice(0, DENIED_NOTE_MAX)
    .map((d) => (d.command ? `\`${d.command.replace(/\s+/g, " ").trim().slice(0, DENIED_NOTE_CHARS)}\`` : d.tool.trim() || "инструмент"));
  const more = denied.length > DENIED_NOTE_MAX ? ` и ещё ${denied.length - DENIED_NOTE_MAX}` : "";
  return `движок отказал исполнителю в ${denied.length} действиях: ${list.join("; ")}${more}`;
}

/** Префиксы для вопроса о разрешении: отказы Bash вне команд проекта и команд агента (`allowed_commands`). */
export function permissionPrefixes(denials: EngineDenial[], projectCommands: string[], agent?: Agent): string[] {
  return permissionCandidates(denials, agentCommands(projectCommands, agent));
}

/** Отказы Bash вне команд проекта и агента → пауза с вопросом о разрешении; вопрос задан — true. */
function askPermission(ctx: WorkerCtx, id: string, res: Launch): boolean {
  const { db, board, pid, agent, opts } = ctx;
  if (!res.denials || res.denials.length === 0) return false;
  const prefixes = permissionPrefixes(res.denials, getProject(db, pid)?.commands ?? [], agent);
  if (prefixes.length === 0) return false;
  board.askPermission(pid, id, prefixes);
  opts.log(`${id} → hold (нужна команда ${prefixes[0]})`);
  return true;
}

/** unreview: снять проверяющего, задача остаётся в review. */
export function unreview(ctx: WorkerCtx, id: string, why: string): void {
  ctx.board.reap(ctx.pid, (agent, t) => (t.id === id && t.status === "review" && agent === ctx.name ? why : null));
}

/** Итог запуска проверяющего по задаче id. */
export async function afterReview(ctx: WorkerCtx, id: string, te: EngineRun, res: Launch): Promise<void> {
  const { db, pid, name, signal, opts } = ctx;
  const mine = () => {
    const t = getTask(db, pid, id);
    return t?.status === "review" && t.reviewer === name;
  };
  if (signal.aborted) {
    if (mine()) unreview(ctx, id, `исполнитель ${name} остановлен`);
    throw new Stop(STOPPED);
  }
  const limit = limitHit(ctx, te.engine, res, id);
  if (limit && mine()) {
    charge(ctx, id, "reviewer", te.engine, res);
    if (fallbackConfigured(db, pid) && (await moveOnLimit(ctx, id, te, limit, true))) return;
    if (mine()) {
      unreview(ctx, id, limit);
      throw new Stop(`лимит движка: ${limit}. Проверка ${id} освобождена. Останавливаюсь.`);
    }
    const after = getTask(db, pid, id);
    if (after?.status === "done") {
      opts.log(`${id} — одобрена`);
      await opts.onDone?.(id);
    }
    return;
  }
  if (res.exitCode !== 0 && !res.usage && mine()) {
    unreview(ctx, id, startFailure(te.engine, res));
    throw new Stop(`ОШИБКА ЗАПУСКА: ${te.engine} не стартовал (код ${res.exitCode}). Проверка ${id} освобождена. Останавливаюсь.`);
  }
  charge(ctx, id, "reviewer", te.engine, res);
  const cur = getTask(db, pid, id);
  if (mine()) {
    const turns = hitMaxTurns(res.usage) ? `: ${maxTurnsReason(te.maxTurns, "reviewer")}` : "";
    ctx.board.hold(pid, id, `проверяющий ${name} завершился, не вынеся решения${turns}`, "auto");
    opts.log(`${id} → hold (проверка без решения)`);
  } else if (cur?.status === "done") {
    opts.log(`${id} — одобрена`);
    await opts.onDone?.(id);
  } else if (cur?.status === "new" || cur?.status === "hold") {
    const back = getTaskDetail(db, pid, id)!
      .events.filter((e) => e.text.startsWith("ВОЗВРАЩЕНА С ПРОВЕРКИ: "))
      .at(-1);
    opts.log(`${id} — возвращена автору: ${(back?.text ?? "").replace("ВОЗВРАЩЕНА С ПРОВЕРКИ: ", "").slice(0, 200)}`);
  }
}
