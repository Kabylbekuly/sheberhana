import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Project } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { nowMinute } from "../core/time.ts";
import { getCheckSlots } from "../db/settings.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import { git, sh } from "../git/exec.ts";
import { worktreeBase } from "../git/worktree.ts";
import { runCheck, type CheckResult } from "./check.ts";
import {
  failureSignature,
  fixTaskBody,
  fullCheckPartCommand,
  getFullCheckParts,
  getFullCheckPauseMs,
  runFullCheckParts,
  readJson,
  type FullCheckState,
} from "./merge-checked.ts";
import { setSetting } from "../db/settings.ts";

// Полный прогон основной ветки проекта (фоновый, не в очереди слияния): сама проверка и разбор её итога.

const stateKey = (projectId: number) => `full_check:${projectId}`;

export function readFullCheckState(db: DatabaseSync, projectId: number): FullCheckState {
  return readJson<FullCheckState>(db, stateKey(projectId), { count: 0, since: [] });
}

export function writeFullCheckState(db: DatabaseSync, projectId: number, s: FullCheckState): void {
  setSetting(db, stateKey(projectId), JSON.stringify(s));
}

export async function defaultFullCheck(db: DatabaseSync, project: Project): Promise<CheckResult> {
  const dir = path.join(worktreeBase(project.path), ".fullcheck");
  const ref = `refs/heads/${project.main_branch}`;
  if (fs.existsSync(dir)) {
    await git(dir, ["reset", "--hard", "-q"]);
    const c = await git(dir, ["checkout", "-q", "--detach", ref]);
    if (c.code !== 0) return { ok: false, skipped: false, output: "не удалось обновить копию для полного прогона" };
  } else {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const a = await git(project.path, ["worktree", "add", "--detach", dir, ref]);
    if (a.code !== 0) return { ok: false, skipped: false, output: "не удалось создать копию для полного прогона" };
    if (project.setup.trim() !== "") await sh(dir, project.setup);
  }
  // по частям с паузами (merge-checked.ts); каждая часть ждёт слот полной проверки наравне с остальными.
  // Копия стоит на одном коммите все части. Без app/scripts/test-part.ts (чужой проект, старый main) — целиком.
  const parts = fs.existsSync(path.join(dir, "app", "scripts", "test-part.ts")) ? getFullCheckParts(db) : 1;
  return runFullCheckParts({
    parts,
    pauseMs: getFullCheckPauseMs(db),
    runPart: (k) => runCheck(dir, fullCheckPartCommand(k, parts), { kind: "full", lines: 60, limit: () => getCheckSlots(db, "full") }),
  });
}

export function onFullCheckDone(db: DatabaseSync, board: Board, project: Project, snapshot: string[], r: CheckResult): void {
  const s = readFullCheckState(db, project.id);
  if (r.ok) {
    // зелёный: прошлый список закрыт; слияния, пришедшие во время прогона, остаются в списке
    s.since = s.since.filter((id) => !snapshot.includes(id));
    delete s.failure;
    writeFullCheckState(db, project.id, s);
    return;
  }
  const failed = r.failed ?? [];
  const sig = failureSignature(failed, r.output);
  const open = s.failure && s.failure.sig === sig ? getTask(db, project.id, s.failure.task) : undefined;
  const text = `полный прогон на ${project.main_branch} упал снова: ${failed.length ? failed.join("; ") : "имена тестов не выделены"}\nслияния с прошлого зелёного прогона: ${snapshot.join(", ") || "—"}`;
  if (open && open.status !== "old") {
    board.note(project.id, open.id, "sheber", text);
    return;
  }
  const sprints = listTasks(db, project.id).map((t) => t.sprint);
  const base = `SPR-${sprints.length ? Math.max(...sprints) : 1}-SERVER-FULL_CHECK_FIX_${nowMinute().replace(/[-: ]/g, "")}`;
  let id = base;
  for (let n = 2; getTask(db, project.id, id); n++) id = `${base}_${n}`;
  board.create(project.id, {
    id,
    title: "Починить: полный прогон упал",
    priority: "P1",
    body: fixTaskBody(failed, r.output, snapshot),
  });
  // пауза с вопросом — пункт в «Ждёт меня»: владелец решает, чинить сейчас или нет
  board.ask(project.id, id, { question: `Полный прогон на ${project.main_branch} упал (${failed.length || "?"} тест.) — чинить сейчас?`, options: ["Чинить", "Отложить"] });
  s.failure = { sig, task: id };
  writeFullCheckState(db, project.id, s);
}
