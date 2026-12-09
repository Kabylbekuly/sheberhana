import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CreateProjectSchema, CreateTaskSchema, isTrusted } from "@sheberhana/shared";
import type { CheckResult } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { TRUSTED_NOTE } from "../src/core/board-done.ts";
import { lensesFor } from "../src/core/lenses.ts";
import { claudeArgs } from "../src/engines/claude.ts";
import { agyPermissions } from "../src/engines/antigravity.ts";
import type { EngineJob } from "../src/engines/types.ts";
import { workerPrompt } from "../src/runner/worker-context.ts";
import { hasBranchCommits } from "../src/runner/session.ts";

// Доверять агенту по умолчанию (решение владельца 09.12.2026): строгость — галочками задачи.

const T0 = "2026-12-09 10:00";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const pid = p.id;
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], complexity: "normal", ...extra }));
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  return { db, pid, board, mk, texts };
}

const ok: CheckResult = { ok: true, skipped: false, output: "ok" };
const fail: CheckResult = { ok: false, skipped: false, output: "FAIL" };

function guards(o: { clean?: boolean; committed?: boolean; check?: CheckResult } = {}) {
  const calls = { check: 0 };
  return {
    calls,
    g: {
      isClean: async () => o.clean ?? true,
      committed: async () => o.committed ?? true,
      check: async () => {
        calls.check++;
        return o.check ?? ok;
      },
    },
  };
}

test("галочки строгости: по умолчанию сняты, хранятся, verify_agent сам при hard, правка пишет журнал", () => {
  const s = setup();
  const plain = s.mk("SPR-1-A-PLAIN");
  assert.equal(plain.strict_tests, false);
  assert.equal(plain.strict_security, false);
  assert.equal(plain.verify_agent, false);
  assert.equal(isTrusted(plain), true);
  assert.equal(s.mk("SPR-1-A-HARD", { complexity: "hard" }).verify_agent, true);
  assert.equal(s.mk("SPR-1-A-HARDOFF", { complexity: "hard", verify_agent: false }).verify_agent, false);
  const strict = s.mk("SPR-1-A-STRICT", { strict_tests: true, strict_security: true });
  assert.equal(strict.strict_tests, true);
  assert.equal(strict.strict_security, true);
  assert.equal(isTrusted(strict), false);
  const t = s.board.update(s.pid, "SPR-1-A-PLAIN", { strict_tests: true, verify_agent: true });
  assert.equal(t.strict_tests, true);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-PLAIN")?.verify_agent, true);
  assert.ok(s.texts("SPR-1-A-PLAIN").includes("lead · строгость: +тесты, +проверка другим агентом"));
});

test("done задачи на доверии: без «Итога» и без check — только чистое дерево и коммит", async () => {
  const s = setup();
  s.mk("SPR-1-A-T");
  s.board.take(s.pid, "SPR-1-A-T", "dev");
  const dirty = guards({ clean: false });
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-T", { review: false, guards: dirty.g }), /незакоммиченные изменения/);
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-T", { review: false, guards: guards({ committed: false }).g }),
    /в ветке задачи нет коммитов/,
  );
  // check падает, но на доверии её не зовут; «Итог» пуст (шаблон) — не отказ
  const g = guards({ check: fail });
  const res = await s.board.done(s.pid, "SPR-1-A-T", { review: false, guards: g.g });
  assert.equal(res.task.status, "done");
  assert.equal(g.calls.check, 0);
  assert.ok(s.texts("SPR-1-A-T").includes(`dev · ${TRUSTED_NOTE}`));
});

test("done с галочкой «Тесты»: «Итог», критерии и check — как раньше", async () => {
  const s = setup();
  s.mk("SPR-1-A-S", { strict_tests: true });
  s.board.take(s.pid, "SPR-1-A-S", "dev");
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-S", { review: false, guards: guards().g }), /заполни раздел «Итог»/);
  s.board.update(s.pid, "SPR-1-A-S", { body: DONE_BODY });
  const bad = guards({ check: fail });
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-S", { review: false, guards: bad.g }), /не закрыта/);
  assert.equal(bad.calls.check, 1);
  const g = guards();
  const res = await s.board.done(s.pid, "SPR-1-A-S", { review: false, guards: g.g });
  assert.equal(res.task.status, "done");
  assert.equal(g.calls.check, 1);
});

test("линзы: на доверии нет и у сложной задачи; галочка «Безопасность» — линза security", async () => {
  const project = { review_lenses: undefined, review_lenses_from: undefined };
  assert.deepEqual(lensesFor(project, { complexity: "hard" }), []);
  assert.deepEqual(lensesFor(project, { complexity: "easy", strict_security: true }), ["security"]);
  const s = setup();
  s.mk("SPR-1-A-H", { complexity: "hard", verify_agent: false });
  s.mk("SPR-1-A-SEC", { strict_security: true });
  for (const id of ["SPR-1-A-H", "SPR-1-A-SEC"]) s.board.take(s.pid, id, "dev");
  const h = await s.board.done(s.pid, "SPR-1-A-H", { review: false, guards: guards().g, lenses: true });
  assert.equal(h.task.lenses_pending, undefined);
  const sec = await s.board.done(s.pid, "SPR-1-A-SEC", { review: false, guards: guards().g, lenses: true });
  assert.equal(sec.task.lenses_pending, true);
  assert.ok(s.texts("SPR-1-A-SEC").some((t) => t.includes("идут линзы: security")));
});

test("возвраты: на доверии без предела, с галочкой — пауза по SHEBER_REVIEW_MAX", async () => {
  const s = setup();
  const cycle = async (id: string, n: number) => {
    let status = "";
    for (let i = 0; i < n; i++) {
      s.board.take(s.pid, id, "dev");
      await s.board.done(s.pid, id, { review: true, guards: guards().g });
      s.board.reviewTake(s.pid, "rev", { id });
      status = s.board.reject(s.pid, id, "rev", "замечание").status;
    }
    return status;
  };
  s.mk("SPR-1-A-FREE");
  assert.equal(await cycle("SPR-1-A-FREE", 4), "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-FREE")?.returns, 4);
  s.mk("SPR-1-A-LIM", { strict_security: true }); // у verify_agent свой путь: один возврат без паузы (runner-verify-agent)
  assert.equal(await cycle("SPR-1-A-LIM", 2), "hold");
});

test("возвраты владельца: у задачи на доверии паузы по OWNER_RETURN_MAX нет", async () => {
  const s = setup();
  s.mk("SPR-1-A-OWN");
  for (let i = 0; i < 4; i++) {
    s.board.take(s.pid, "SPR-1-A-OWN", "dev");
    await s.board.done(s.pid, "SPR-1-A-OWN", { review: false, guards: guards().g });
    const t = s.board.returnByOwner(s.pid, "SPR-1-A-OWN", { text: "переделай", comments: [] });
    assert.equal(t.status, "new");
  }
});

function job(extra: Partial<EngineJob> = {}): EngineJob {
  return {
    role: "worker",
    agent: "w1",
    taskId: "SPR-1-X-A",
    taskFile: "/tmp/t/.tasks/SPR-1-X-A.md",
    cwd: "/tmp/t/wt",
    prompt: "задание",
    maxTurns: 10,
    mainBranch: "main",
    allowedCommands: ["npm test"],
    session: {} as EngineJob["session"],
    signal: new AbortController().signal,
    ...extra,
  };
}

const allowed = (args: string[]) => {
  const i = args.indexOf("--allowedTools");
  const end = args.findIndex((a, j) => j > i && a.startsWith("--"));
  return args.slice(i + 1, end < 0 ? undefined : end);
};

test("разрешения исполнителя: на доверии весь Bash, с «Безопасностью» — прежний список", () => {
  const open = allowed(claudeArgs(job({ openCommands: true })));
  assert.ok(open.includes("Bash"));
  assert.ok(!open.some((a) => a.startsWith("Bash(")));
  const strict = allowed(claudeArgs(job()));
  assert.ok(!strict.includes("Bash"));
  assert.ok(strict.includes("Bash(git:*)"));
  assert.ok(agyPermissions(job({ openCommands: true })).allow.includes("command(*)"));
  assert.ok(!agyPermissions(job()).allow.includes("command(*)"));
});

test("задание исполнителя: на доверии — любые команды и done без «Итога»-проверок", () => {
  const p = workerPrompt(job({ openCommands: true, trustedDone: true }), "h", "npm test");
  assert.match(p, /разрешены любые команды/);
  assert.match(p, /done проверит только, что всё закоммичено/);
  assert.doesNotMatch(p, /нет среди разрешённых/);
  const q = workerPrompt(job({ allowedCommands: [] }), "h", "npm test");
  assert.match(q, /нет среди разрешённых/);
  assert.match(q, /пуст «Итог»/);
});

test("hasBranchCommits: коммит в ветке сверх main — true, без коммитов — false, не репозиторий — true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trust-commits-"));
  try {
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
    g("init", "-q", "-b", "main");
    g("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
    // на самой главной ветке сравнивать не с чем — не отказ
    assert.equal(await hasBranchCommits(dir, "main"), true);
    g("checkout", "-q", "-b", "task/X");
    assert.equal(await hasBranchCommits(dir, "main"), false);
    g("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "work");
    assert.equal(await hasBranchCommits(dir, "main"), true);
    assert.equal(await hasBranchCommits(os.tmpdir(), "main"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
