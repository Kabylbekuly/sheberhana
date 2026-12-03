import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { register } from "../src/api/rooms-tester.ts";
import type { ApiContext } from "../src/api/context.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, createTopic, ensureProjectRoom, getTopic, listMessages } from "../src/db/rooms.ts";
import { updateTask } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { watchCases } from "../src/rooms/case-watch.ts";
import { takeCase, triageCase } from "../src/rooms/case.ts";
import { REPLY_FILE, THREAD_FILE } from "../src/rooms/prompt.ts";
import { TESTER_VERDICT_MARK, setTesterEnabled } from "../src/rooms/tester.ts";

// Боевая сборка хода тестировщика (api/rooms-tester.ts → register): наблюдатель запускается из register
// на зависимостях roomAgentBase, ход получает и общие действия базы (propose_split), и свои (retest_verdict),
// и раздел треда «Задачи обращения и их итог». Подставной движок, база в памяти, настоящий case-watch.

const T0 = "2026-12-01 10:00:00";
const ITOG = "Поле «телефон» сохраняется; добавлен тест profile-phone.";

function usage(cost: number): EngineEvent {
  return { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "fake-1" };
}

test("register: ход тестировщика с движком сервиса доходит до retest_verdict, действия базы и раздел треда на месте", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-room-tester-reg-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const plansDir = path.join(root, "plans");
  fs.mkdirSync(plansDir);
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T0);
  const analyst = insertAgent(db, { name: "an", role: "lead", engine: "fake", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: analyst.id, role: "analyst" });
  const tester = insertAgent(db, { name: "qa", role: "lead", engine: "fake", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: tester.id, role: "tester", on_duty: true });
  setTesterEnabled(db, room.id, true);

  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job) {
      jobs.push(job);
      const reply = {
        text: "Проверил.",
        kind: "message",
        actions: [
          // действие базы (ASSIGN_AGENT_ACTIONS): известно ходу, но тестировщику не разрешено
          { type: "propose_split", analysis: "—", items: [] },
          { type: "retest_verdict", ok: true, checked: "обработчик сохранения и тест profile-phone на main" },
        ],
      };
      fs.writeFileSync(path.join(job.outDir!, REPLY_FILE), JSON.stringify(reply));
      yield usage(0.05);
      yield { type: "end", exit_code: 0 };
    },
  };

  const app = Fastify({ logger: false });
  const ctx = { db, bus, board, engines: { fake: adapter }, plansDir, filesDir: path.join(root, "files") } as unknown as ApiContext;
  register(app, ctx);
  await app.ready();
  const watch = watchCases({ db, bus, now: () => T0, intervalMs: 0 });
  t.after(async () => {
    await app.close(); // onClose: наблюдатель остановлен и дождался хода
    watch.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sig = createTopic(db, { room_id: room.id, kind: "case", title: "Не сохраняется телефон", author: "owner", brief: "Телефон пропадает", time: T0 });
  takeCase(db, sig.id, `agent:${analyst.id}`, T0);
  const { task } = triageCase({ db, board }, sig.id, `agent:${analyst.id}`, { result: "task", title: "Починить телефон в профиле" }, T0);
  const body = String((db.prepare("SELECT body FROM tasks WHERE id = ?").get(task!.id) as { body: string }).body);
  db.prepare("UPDATE tasks SET body = ? WHERE id = ?").run(body.replace("<!-- Заполняет исполнитель при закрытии. -->", ITOG), task!.id);
  updateTask(db, pid, task!.id, { status: "done" });
  board.markMerged(pid, task!.id, "abcdef1234567", "main");
  assert.equal(getTopic(db, sig.id)!.status, "retest");

  // ход закончен, когда в теме появился вывод тестировщика (наблюдатель внутри register — ждём опросом)
  const deadline = Date.now() + 10_000;
  while (!listMessages(db, room.id, { topic_id: sig.id, limit: 500 }).some((m) => m.text.startsWith(TESTER_VERDICT_MARK))) {
    assert.ok(Date.now() < deadline, "ход тестировщика не дошёл до вывода");
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(jobs.length, 1);
  const job = jobs[0]!;
  // threadSections из register: в треде задачи обращения с итогом
  const thread = fs.readFileSync(path.join(job.outDir!, THREAD_FILE), "utf8");
  assert.ok(thread.includes("Задачи обращения и их итог"), thread);
  assert.ok(thread.includes(ITOG), thread);
  // extraActions из register: своё действие в подсказке промпта
  assert.match(job.prompt, /retest_verdict/);
  // ход идёт в папке комнат рядом с папкой планов (roomAgentBase)
  assert.ok(job.outDir!.startsWith(path.join(root, "rooms")), job.outDir);

  const msgs = listMessages(db, room.id, { topic_id: sig.id, limit: 500 });
  const verdict = msgs.find((m) => m.text.startsWith(TESTER_VERDICT_MARK));
  assert.ok(verdict);
  assert.equal(verdict.author, `agent:${tester.id}`);
  assert.match(verdict.text, /^перепроверка тестировщика: ✓/);
  // действие базы осталось в наборе: отказ по праву роли, а не «такого действия у агентов нет»
  const split = msgs.find((m) => m.kind === "system" && m.text.startsWith("действие отклонено: propose_split"));
  assert.ok(split, msgs.map((m) => m.text).join("\n"));
  assert.match(split.text, /роли tester здесь не разрешено/);
  // статус обращения агент не меняет
  assert.equal(getTopic(db, sig.id)!.status, "retest");
});
