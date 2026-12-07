import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { boardScript, claudeBoardHelp, createClaudeAdapter } from "../src/engines/claude.ts";
import { codexBoardHelp } from "../src/engines/codex.ts";
import { agyBoardHelp } from "../src/engines/antigravity.ts";
import type { EngineJob, EngineSession } from "../src/engines/types.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTaskRatings } from "../src/db/ratings.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { getTask } from "../src/db/tasks.ts";
import { boardApprove, parseStars, withStars } from "../src/ratings/stars.ts";
import { createSession } from "../src/runner/session.ts";
import { reviewPrompt } from "../src/runner/worker.ts";

// `sheber approve <ID> <имя> ["текст"] [звёзды]` через настоящий скрипт доски и движок claude с заглушкой CLI.

const STUB = `#!/usr/bin/env bash
case "$STUB_MODE" in
  board)
    while IFS= read -r line; do
      eval "set -- $line"
      out="$("$STUB_SHEBER" "$@" 2>&1)"; echo "$1 rc=$? $out"
    done < "$STUB_CMDS"
    ;;
esac
`;

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-ratings-sheber-"));
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: root }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const bin = path.join(root, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  fs.mkdirSync(path.join(root, ".tasks"));
  fs.mkdirSync(path.join(root, "wt"));

  /** Задача на проверке: dev-1 сделал её запуском модели model. */
  const inReview = async (id: string, model = "claude-sonnet-5-5") => {
    board.create(p.id, { id, title: id, priority: "P2" });
    board.take(p.id, id, "dev-1");
    const r = insertRun(db, { project_id: p.id, task_id: id, agent: "dev-1", role: "worker", engine: "claude", model, started: nowSecond() });
    finishRun(db, r.id, { finished: nowSecond(), status: "ok", exit_code: 0, seconds: 1 });
    await board.done(p.id, id, { force: true, review: true, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  };

  const job = (id: string, session: EngineSession): EngineJob => {
    const taskFile = path.join(root, ".tasks", `${id}.md`);
    fs.writeFileSync(taskFile, "# задача\n");
    return {
      role: "reviewer",
      agent: "rev-1",
      taskId: id,
      taskFile,
      cwd: path.join(root, "wt"),
      prompt: "задание",
      maxTurns: 5,
      mainBranch: "main",
      allowedCommands: [],
      session,
      signal: new AbortController().signal,
    };
  };

  const reviewerSession = (id: string) =>
    withStars(
      createSession({ board, projectId: p.id, taskId: id, agent: "rev-1", taskFile: path.join(root, ".tasks", `${id}.md`), worktree: path.join(root, "wt"), check: "", review: true }),
      db,
      { project_id: p.id, task_id: id, agent: "rev-1" },
    );

  /** Прогон команд доски от лица проверяющего; ответ — строки «команда rc=код вывод». */
  const sheber = async (j: EngineJob, cmds: string[]): Promise<string[]> => {
    const cmdsFile = path.join(root, `cmds-${j.taskId}`);
    fs.writeFileSync(cmdsFile, cmds.join("\n") + "\n");
    const env = { ...process.env, STUB_MODE: "board", STUB_CMDS: cmdsFile, STUB_SHEBER: boardScript(j) };
    const out: EngineEvent[] = [];
    for await (const e of createClaudeAdapter({ bin, env }).run(j)) out.push(e);
    return out.flatMap((e) => (e.type === "text" ? [e.text] : []));
  };

  return { db, p, inReview, job, reviewerSession, sheber };
}

test("sheber approve со звёздами пишет оценку проверяющего; неверные звёзды — отказ без одобрения", async () => {
  const w = world();
  await w.inReview("SPR-1-X-A");
  const j = w.job("SPR-1-X-A", w.reviewerSession("SPR-1-X-A"));
  const texts = await w.sheber(j, [`approve SPR-1-X-A rev-1 "чисто" 9`, `approve SPR-1-X-A rev-1 "чисто" 4`]);
  assert.match(texts[0]!, /^approve rc=1 .*звёзды/);
  assert.match(texts[1]!, /^approve rc=0 .*одобрена, звёзды: 4/);
  assert.equal(getTask(w.db, w.p.id, "SPR-1-X-A")?.status, "done");
  const list = listTaskRatings(w.db, w.p.id, "SPR-1-X-A");
  assert.deepEqual(
    list.map((r) => [r.by_kind, r.by_name, r.stars, r.text, r.engine, r.model]),
    [["reviewer", "rev-1", 4, "чисто", "claude", "claude-sonnet-5-5"]],
  );
});

test("sheber approve ID имя 5 — одни звёзды; sheber approve без звёзд — как раньше, без оценки", async () => {
  const w = world();
  await w.inReview("SPR-1-X-B", "claude-opus-5-5");
  await w.inReview("SPR-1-X-C");
  const tb = await w.sheber(w.job("SPR-1-X-B", w.reviewerSession("SPR-1-X-B")), [`approve SPR-1-X-B rev-1 5`]);
  assert.match(tb[0]!, /^approve rc=0/);
  const rb = listTaskRatings(w.db, w.p.id, "SPR-1-X-B");
  assert.deepEqual(rb.map((r) => [r.stars, r.text, r.model]), [[5, "", "claude-opus-5-5"]]);

  const tc = await w.sheber(w.job("SPR-1-X-C", w.reviewerSession("SPR-1-X-C")), [`approve SPR-1-X-C rev-1 "годится"`]);
  assert.match(tc[0]!, /^approve rc=0 SPR-1-X-C одобрена$/);
  assert.equal(getTask(w.db, w.p.id, "SPR-1-X-C")?.status, "done");
  assert.deepEqual(listTaskRatings(w.db, w.p.id, "SPR-1-X-C"), []);
});

test("неудачное одобрение со звёздами оценку не пишет; сессия без звёзд одобряет как раньше", async () => {
  const w = world();
  await w.inReview("SPR-1-X-D");
  // автор не может одобрить свою задачу
  const own = withStars(
    createSession({ board: createBoard({ db: w.db, bus: new EventBus() }), projectId: w.p.id, taskId: "SPR-1-X-D", agent: "dev-1", taskFile: "/nope", worktree: "/nope", check: "", review: true }),
    w.db,
    { project_id: w.p.id, task_id: "SPR-1-X-D", agent: "dev-1" },
  );
  const res = await own.approveStars(undefined, 5);
  assert.equal(res.ok, false);
  assert.deepEqual(listTaskRatings(w.db, w.p.id, "SPR-1-X-D"), []);

  const calls: string[] = [];
  const plain: EngineSession = {
    note: async () => ({ ok: true, message: "" }),
    hold: async () => ({ ok: true, message: "" }),
    done: async () => ({ ok: true, message: "" }),
    approve: async (t) => {
      calls.push(`approve ${t ?? ""}`);
      return { ok: true, message: "ok" };
    },
    reject: async () => ({ ok: true, message: "" }),
  };
  assert.equal((await boardApprove(plain, "x", "3")).ok, true);
  assert.equal((await boardApprove(plain, "  ", null)).ok, true);
  assert.equal((await boardApprove(plain, "x", "0")).ok, false);
  assert.deepEqual(calls, ["approve x", "approve "]);
  assert.equal(parseStars(""), undefined);
  assert.equal(parseStars("5"), 5);
  assert.equal(parseStars("4.5"), "bad");
});

test("подсказки проверяющему и задание проверяющего просят звёзды и объясняют их", () => {
  const job = {
    role: "reviewer",
    agent: "rev-1",
    taskId: "SPR-1-X-A",
    taskFile: "/t/.tasks/SPR-1-X-A.md",
    cwd: "/t/wt",
    prompt: "",
    maxTurns: 5,
    mainBranch: "main",
    allowedCommands: [],
    session: {} as EngineSession,
    signal: new AbortController().signal,
  } satisfies EngineJob;
  for (const help of [claudeBoardHelp(job), agyBoardHelp(job), codexBoardHelp(job)]) {
    assert.ok(help.includes(`approve SPR-1-X-A rev-1 "коротко почему" 4`), help);
    assert.ok(help.includes("5 — сделано чисто, ничего не поправить"));
    assert.ok(help.includes("1 — одобряю вынужденно"));
  }
  const worker = claudeBoardHelp({ ...job, role: "worker" });
  assert.ok(!worker.includes("звёзды"));
  const prompt = reviewPrompt(job, "помощь", "dev-1");
  assert.ok(prompt.includes("звёзды 1–5"));
  assert.ok(prompt.includes("4 — мелочи"));
  assert.ok(prompt.includes("3 — работает, но есть заметные недочёты"));
  assert.ok(prompt.includes("2 — еле прошло"));
});
