import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { OrchestraRole } from "@sheberhana/shared";
import { EventBus } from "../core/bus.ts";
import { nowSecond } from "../core/time.ts";
import { insertAgent } from "../db/agents.ts";
import { openDb } from "../db/index.ts";
import { getOrchestra, insertOrchestra, insertOrchestraMessage, insertOrchestraRole, listOrchestraMessages, updateOrchestra } from "../db/orchestra.ts";
import { insertProject } from "../db/projects.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { createOrchestraRunner } from "./rounds.ts";
import { stuckRoles } from "./rounds-step.ts";
import type { StuckInfo } from "./rounds-step.ts";
import { AUTO_RETRY_TEXT, CONTINUE_TEXT, LIMIT_RETRY_MARK, MAX_AUTO_RETRIES, ROLE_FAILED_TEXT, autoRetryCount, limitRetryAt } from "./rounds-text.ts";
import { TEAM_APPROVED_TEXT } from "./team.ts";

const PAUSE_BASE = `${ROLE_FAILED_TEXT} Роль analyst — движок claude упёрся в лимит расхода. Устраните причину и нажмите «Продолжить».`;
const NOON = new Date(2026, 11, 11, 12, 0, 0);
const at = (d: Date) => `${LIMIT_RETRY_MARK}${nowSecond(d)}.`;
const minutes = (n: number) => new Date(NOON.getTime() + n * 60_000);

/** Движок, который ждёт отмены: сам оркестр после повтора ничего не успевает записать. */
const hangingEngine: EngineAdapter = {
  name: "claude",
  async *run(job) {
    await new Promise((r) => job.signal.addEventListener("abort", r, { once: true }));
    yield { type: "end", exit_code: 1, error: "stopped" };
  },
};

function world(t: { after: (fn: () => void | Promise<void>) => void }, pauseTexts: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-retry-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, { project_id: project.id, goal: "Цель", autopilot: false, created: "2026-11-27 10:00:00" });
  const agent = insertAgent(db, { name: "a-sonnet", role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [] });
  for (const [key, phase] of [["editor", "need"], ["backend", "build"]] as const) {
    insertOrchestraRole(db, { build_id: build.id, key, title: `Роль ${key}`, rights: "worker", phase, instruction: "i", agent_id: agent.id });
  }
  const say = (text: string, author: "orchestrator" | "owner" = "orchestrator") =>
    insertOrchestraMessage(db, { build_id: build.id, author, kind: author === "owner" ? "message" : "system", text, round: 1, created: "2026-11-27 10:01:00" });
  say(`${TEAM_APPROVED_TEXT} владельцем`);
  for (const text of pauseTexts) say(text);
  updateOrchestra(db, orchestra.id, { status: "paused", updated: "2026-11-27 10:02:00" });
  const runner = createOrchestraRunner({ db, bus: new EventBus(), engines: { claude: hangingEngine }, plansDir: path.join(root, "plans") });
  t.after(async () => {
    await runner.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, runner, id: orchestra.id, buildId: build.id, say };
}

const role = (key: string): OrchestraRole => ({ key, title: `Роль ${key}`, phase: "need", rights: "worker" }) as OrchestraRole;
const fresh = (): StuckInfo => ({ limit: false, other: false, until: null, unknownUntil: false });

test("лимит сброшен — пауза role_failed продолжается сама, с системным сообщением", async (t) => {
  const w = world(t, [`${PAUSE_BASE} ${at(minutes(-1))}`]);
  w.runner.retryLimitPaused(NOON);
  assert.equal(getOrchestra(w.db, w.id)!.status, "running");
  const texts = listOrchestraMessages(w.db, w.buildId).map((m) => m.text);
  assert.ok(texts.some((x) => x.startsWith(AUTO_RETRY_TEXT) && x.includes(`1 из ${MAX_AUTO_RETRIES}`)), texts.join("\n"));
});

test("лимит не сброшен — оркестр ждёт", async (t) => {
  const w = world(t, [`${PAUSE_BASE} ${at(minutes(10))}`]);
  w.runner.retryLimitPaused(NOON);
  assert.equal(getOrchestra(w.db, w.id)!.status, "paused");
  assert.ok(!listOrchestraMessages(w.db, w.buildId).some((m) => m.text.startsWith(AUTO_RETRY_TEXT)));
});

test("пауза не по лимиту (без пометки) не повторяется сама", async (t) => {
  const w = world(t, [`${ROLE_FAILED_TEXT} Роль ux не ответила 2 раза подряд. Устраните причину и нажмите «Продолжить».`]);
  w.runner.retryLimitPaused(minutes(60 * 24));
  assert.equal(getOrchestra(w.db, w.id)!.status, "paused");
});

test("пауза от вопроса владельцу не трогается", async (t) => {
  const w = world(t, ["Ждём ответа владельца"]);
  w.runner.retryLimitPaused(minutes(60 * 24));
  assert.equal(getOrchestra(w.db, w.id)!.status, "paused");
});

test("предел автоповторов подряд: после него оркестр ждёт владельца, слово владельца счёт обнуляет", async (t) => {
  const retried = Array.from({ length: MAX_AUTO_RETRIES }, () => `${AUTO_RETRY_TEXT} (n): чат продолжается.`);
  const w = world(t, [...retried, `${PAUSE_BASE} ${at(minutes(-1))}`]);
  w.runner.retryLimitPaused(NOON);
  assert.equal(getOrchestra(w.db, w.id)!.status, "paused");

  w.say("продолжайте", "owner");
  w.say(`${PAUSE_BASE} ${at(minutes(-1))}`);
  w.runner.retryLimitPaused(NOON);
  assert.equal(getOrchestra(w.db, w.id)!.status, "running");
});

test("stuckRoles: лимит с временем сброса, без времени и иная причина различаются", () => {
  const engineFor = () => ({ engine: "claude" }) as never;
  const limit = "You hit your spend cap set by the owner of your workspace.";
  const info = fresh();
  const a = stuckRoles({ engineFor }, [{ role: role("a"), res: { messages: [], answered: false, run_id: null, error: limit } }], new Map(), info);
  assert.equal(a.length, 1);
  assert.deepEqual([info.limit, info.other, info.unknownUntil], [true, false, true]);

  const plain = fresh();
  const counts = new Map([["b", 1]]);
  const b = stuckRoles({ engineFor }, [{ role: role("b"), res: { messages: [], answered: false, run_id: null, error: "файл не создан" } }], counts, plain);
  assert.equal(b.length, 1);
  assert.deepEqual([plain.limit, plain.other], [false, true]);
});

test("limitRetryAt и autoRetryCount читают пометки", () => {
  assert.equal(limitRetryAt(`${PAUSE_BASE} ${at(NOON)}`)?.getTime(), NOON.getTime());
  assert.equal(limitRetryAt(PAUSE_BASE), null);
  assert.equal(limitRetryAt(`Другое ${at(NOON)}`), null);
  const m = (author: "owner" | "orchestrator", text: string) => ({ author, kind: author === "owner" ? "message" : "system", text }) as never;
  assert.equal(autoRetryCount([m("orchestrator", AUTO_RETRY_TEXT), m("orchestrator", CONTINUE_TEXT), m("orchestrator", AUTO_RETRY_TEXT)]), 1);
  assert.equal(autoRetryCount([m("orchestrator", AUTO_RETRY_TEXT), m("owner", "эй"), m("orchestrator", AUTO_RETRY_TEXT)]), 1);
});
