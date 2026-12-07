import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent } from "@sheberhana/shared";
import { createClaudeAdapter } from "../src/engines/claude.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { pingEngine } from "../src/engines/ping.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";

// Заглушка claude: --version печатает версию, иначе по STUB_MODE печатает result.
const STUB = `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; echo "вторая строка"; exit 0; fi
case "$STUB_MODE" in
  ok) echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"total_cost_usd":0.01,"usage":{"input_tokens":5,"output_tokens":2},"modelUsage":{"m":{}}}' ;;
  error) echo '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":2}'; exit 0 ;;
  fail) echo "не вошли: нужен /login" >&2; exit 1 ;;
esac
`;

function stubBin(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-ping-"));
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, STUB, { mode: 0o755 });
  return bin;
}

const adapter = (mode: string) => createClaudeAdapter({ bin: stubBin(), env: { ...process.env, STUB_MODE: mode } });

test("probe claude: нет команды", async () => {
  const a = createClaudeAdapter({ bin: "/нет/такой/claude" });
  assert.deepEqual(await a.probe!(), { installed: false, message: "команда claude не установлена" });
});

test("probe claude: первая строка --version", async () => {
  assert.deepEqual(await adapter("ok").probe!(), { installed: true, version: "9.9.9 (Claude Code)" });
});

test("probe fake", async () => {
  assert.deepEqual(await createFakeAdapter().probe!(), { installed: true, version: "fake" });
});

test("ping claude: result success → отвечает, с расходом", async () => {
  const r = await pingEngine(adapter("ok"), { model: "claude-haiku-5-5" });
  assert.equal(r.ok, true);
  assert.equal(r.message, "отвечает");
  assert.equal(r.name, "claude");
  assert.equal(r.model, "claude-haiku-5-5");
  assert.equal(r.usage?.status, "ok");
  assert.equal(r.usage?.input, 5);
});

test("ping claude: result с ошибкой → не отвечает", async () => {
  const r = await pingEngine(adapter("error"));
  assert.equal(r.ok, false);
  assert.match(r.message, /^не отвечает: /);
  assert.equal(r.usage?.status, "error_max_turns");
});

test("ping claude: код 1 без result → текст из stderr", async () => {
  const r = await pingEngine(adapter("fail"));
  assert.equal(r.ok, false);
  assert.match(r.message, /не отвечает: не вошли: нужен \/login/);
  assert.equal(r.usage, undefined);
});

test("ping claude: нет команды → не отвечает", async () => {
  const r = await pingEngine(createClaudeAdapter({ bin: "/нет/такой/claude" }));
  assert.equal(r.ok, false);
  assert.match(r.message, /не отвечает: claude не запустился/);
});

test("ping fake: задание без задачи → ok, временная папка удалена", async () => {
  const seen: string[] = [];
  const fake = createFakeAdapter();
  const spy: EngineAdapter = {
    name: "fake",
    run(job: EngineJob) {
      seen.push(job.cwd);
      assert.equal(job.role, "lead");
      assert.equal(job.agent, "ping");
      assert.equal(job.taskId, null);
      assert.equal(job.taskFile, null);
      assert.equal(job.maxTurns, 2);
      assert.equal(job.prompt, "Ответь одним словом: ок");
      assert.ok(fs.existsSync(job.cwd));
      return fake.run(job);
    },
  };
  const r = await pingEngine(spy);
  assert.equal(r.ok, true);
  assert.equal(r.usage?.model, "fake-1");
  assert.equal(seen.length, 1);
  assert.ok(!fs.existsSync(seen[0]!));
});

test("session-заглушка отвечает отказом", async () => {
  let answer: { ok: boolean; message: string } | undefined;
  const probe: EngineAdapter = {
    name: "x",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      answer = await job.session.note("привет");
      yield { type: "end", exit_code: 1, error: "x".repeat(500) };
    },
  };
  const r = await pingEngine(probe);
  assert.deepEqual(answer, { ok: false, message: "доска недоступна при проверке" });
  assert.equal(r.message.length, "не отвечает: ".length + 220);
});

test("ping: таймаут, адаптер не заканчивается", async () => {
  const hang: EngineAdapter = {
    name: "hang",
    async *run(): AsyncIterable<EngineEvent> {
      // живой таймер: иначе раннер тестов считает висящий промис ошибкой
      await new Promise((resolve) => setTimeout(resolve, 1500));
      yield { type: "end", exit_code: 0 };
    },
  };
  const t = Date.now();
  const r = await pingEngine(hang, { timeoutMs: 100 });
  assert.ok(Date.now() - t < 5000);
  assert.equal(r.ok, false);
  assert.equal(r.message, "нет ответа за 0 с");
});
