import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { ComplexityEstimate } from "@sheberhana/shared";
import { createJevEstimator } from "../src/routing/jev.ts";
import type { JevEstimator } from "../src/routing/jev.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTaskDetail } from "../src/db/tasks.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function keyFile(content: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-jev-"));
  const file = path.join(dir, "typesafe-key");
  if (content !== null) fs.writeFileSync(file, content);
  return file;
}

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

const answer = (choice: string, confidence: number) => ({
  model: "jev-1.14.0",
  answers: { complexity: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
  usage: { input_tokens: 100, output_tokens: 10 },
});

test("jev: нет файла ключа или он пустой — null, запроса нет", async () => {
  const seen: unknown[] = [];
  for (const file of [keyFile(null), keyFile("  \n")]) {
    const jev = createJevEstimator({ keyFile: file, fetch: fakeFetch(200, answer("hard", 0.9), seen as never) });
    assert.equal(await jev({ title: "x" }), null);
  }
  assert.equal(seen.length, 0);
});

test("jev: запрос по API TypeSafe и уверенный ответ — уровень Jev", async () => {
  const seen: { url?: string; init?: RequestInit }[] = [];
  const jev = createJevEstimator({ keyFile: keyFile("sk-test\n"), fetch: fakeFetch(200, answer("hard", 0.87), seen) });
  const est = await jev({ title: "Миграция схемы", body: "<!-- скрыто -->текст", scope: ["db/a.sql", "-"], depends_on: ["A"] });
  assert.deepEqual(est, { level: "hard", reason: "сложная: оценка Jev, уверенность 87%", source: "jev" });
  assert.equal(seen[0]!.url, "https://api.typesafe.ai/v1/systemone");
  const headers = seen[0]!.init!.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer sk-test");
  const sent = JSON.parse(String(seen[0]!.init!.body));
  assert.equal(sent.model, "jev-latest");
  assert.deepEqual(sent.state, { title: "Миграция схемы", body: "текст", scope: ["db/a.sql"], depends_on: ["A"] });
  assert.equal(sent.questions.complexity.type, "choice");
  assert.deepEqual(Object.keys(sent.questions.complexity.criteria), ["easy", "normal", "hard"]);
});

test("jev: неуверенный, кривой ответ, ошибка HTTP и сети — null", async () => {
  const errors: string[] = [];
  const onError = (m: string) => void errors.push(m);
  const file = keyFile("sk");
  const cases: (typeof fetch)[] = [
    fakeFetch(200, answer("easy", 0.3)),
    fakeFetch(200, answer("medium", 0.9)),
    fakeFetch(200, { answers: {} }),
    fakeFetch(429, { detail: "rate" }),
    (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch,
  ];
  for (const f of cases) assert.equal(await createJevEstimator({ keyFile: file, fetch: f, onError })({ title: "x" }), null);
  assert.equal(errors.length, 4); // неуверенность — не ошибка
});

function setup(jev?: JevEstimator) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-jev-p" }), "2026-01-01 00:00").id;
  const board = createBoard({ db, bus: new EventBus(), jev });
  return { db, pid, board };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test("доска: Jev уточняет автоматическую сложность и пишет запись в журнал", async () => {
  const { db, pid, board } = setup(async () => ({ level: "hard", reason: "сложная: оценка Jev, уверенность 90%", source: "jev" }));
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-JEV", title: "Опечатка в README", scope: ["README.md"] }));
  assert.equal(t.complexity, "easy"); // сначала формула
  await settle();
  const d = getTaskDetail(db, pid, t.id)!;
  assert.equal(d.complexity, "hard");
  assert.equal(d.complexity_auto, true);
  assert.ok(d.events.some((e) => e.text === "сложность уточнена: лёгкая → сложная: оценка Jev, уверенность 90%"));
});

test("доска: сложность, заданная руками, Jev не трогает и не спрашивает", async () => {
  let calls = 0;
  const { db, pid, board } = setup(async () => {
    calls++;
    return { level: "hard", reason: "r", source: "jev" } as ComplexityEstimate;
  });
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-OWN", title: "x", complexity: "easy" }));
  await settle();
  assert.equal(calls, 0);
  assert.equal(getTaskDetail(db, pid, t.id)!.complexity, "easy");
});

test("доска: владелец поменял сложность раньше ответа Jev — ответ не применяется", async () => {
  let release!: (v: ComplexityEstimate) => void;
  const { db, pid, board } = setup(() => new Promise((r) => (release = r)));
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-RACE", title: "Опечатка в README", scope: ["README.md"] }));
  board.update(pid, t.id, { complexity: "normal" });
  release({ level: "hard", reason: "r", source: "jev" });
  await settle();
  assert.equal(getTaskDetail(db, pid, t.id)!.complexity, "normal");
});

test("API оценки: сначала Jev, без ответа Jev — формула", async () => {
  const db = openDb(":memory:");
  let answerWith: ComplexityEstimate | null = { level: "hard", reason: "сложная: оценка Jev, уверенность 80%", source: "jev" };
  const app = buildApp({ db, token: TOKEN, version: "t", jev: async () => answerWith });
  const post = () => app.inject({ method: "POST", url: "/api/routing/estimate", headers: AUTH, payload: { title: "Опечатка в README", scope: ["README.md"] } });
  assert.deepEqual((await post()).json(), answerWith);
  answerWith = null;
  const formula = (await post()).json();
  assert.equal(formula.level, "easy");
  assert.ok(!("source" in formula));
  await app.close();
});
