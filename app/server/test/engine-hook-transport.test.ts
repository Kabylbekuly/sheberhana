import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStateUpdate } from "@sheberhana/shared";
import {
  agentHookEnv,
  AGENT_HOOK_TOKEN_ENV,
  runAgentHookLauncher,
  sendAgentHook,
} from "../src/engines/agent-hooks/launcher.ts";
import { AGENT_HOOK_BODY_LIMIT, startAgentHooks } from "../src/engines/agent-hooks/transport.ts";

function post(url: string, token: string | null, body: string) {
  return fetch(url, {
    method: "POST",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body,
  });
}

async function open(t: test.TestContext, signal?: AbortSignal) {
  const got: AgentStateUpdate[] = [];
  const ch = await startAgentHooks({ onState: (u) => got.push(u), signal });
  t.after(() => ch.close());
  return { ch, got };
}

test("два канала независимы: свои порт, токен и обработчик", async (t) => {
  const a = await open(t);
  const b = await open(t);
  assert.notEqual(a.ch.url, b.ch.url);
  assert.notEqual(a.ch.token, b.ch.token);
  assert.match(a.ch.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal((await post(a.ch.url, a.ch.token, '{"state":"working","source":"hook"}')).status, 204);
  assert.deepEqual(a.got, [{ state: "working", source: "hook" }]);
  assert.deepEqual(b.got, []);
  // токен чужого канала не подходит
  assert.equal((await post(b.ch.url, a.ch.token, '{"state":"finished","source":"hook"}')).status, 401);
  assert.deepEqual(b.got, []);
});

test("неверный токен, без токена и не POST — 401, состояние не меняется", async (t) => {
  const { ch, got } = await open(t);
  const ok = '{"state":"working","source":"hook"}';
  assert.equal((await post(ch.url, "wrong", ok)).status, 401);
  assert.equal((await post(ch.url, null, ok)).status, 401);
  assert.equal((await post(ch.url, `${ch.token}x`, ok)).status, 401);
  const g = await fetch(ch.url, { headers: { authorization: `Bearer ${ch.token}` } });
  assert.equal(g.status, 401);
  assert.deepEqual(got, []);
});

test("плохое тело: не JSON, неизвестное состояние, лишние поля, run_id — 400 без вызова", async (t) => {
  const { ch, got } = await open(t);
  for (const body of [
    "not json",
    "",
    "null",
    '{"state":"sleeping","source":"hook"}',
    '{"state":"working"}',
    '{"state":"working","source":"hook","run_id":7}',
    '{"state":"question","source":"hook","prompt":"секрет"}',
    '{"state":"permission","source":"hook","tool_input":{"cmd":"rm"}}',
  ]) {
    assert.equal((await post(ch.url, ch.token, body)).status, 400, body);
  }
  assert.deepEqual(got, []);
});

test("слишком большое тело — 413 без вызова", async (t) => {
  const { ch, got } = await open(t);
  const big = JSON.stringify({ state: "working", source: "hook", pad: "x".repeat(AGENT_HOOK_BODY_LIMIT) });
  assert.equal((await post(ch.url, ch.token, big)).status, 413);
  assert.deepEqual(got, []);
});

test("дубликат идентичного состояния не даёт перехода, смена даёт", async (t) => {
  const { ch, got } = await open(t);
  const send = (s: string) => post(ch.url, ch.token, JSON.stringify({ state: s, source: "hook" }));
  assert.equal((await send("working")).status, 204);
  assert.equal((await send("working")).status, 204);
  assert.equal((await send("permission")).status, 204);
  assert.equal((await send("permission")).status, 204);
  assert.equal((await send("working")).status, 204);
  assert.deepEqual(got.map((u) => u.state), ["working", "permission", "working"]);
});

test("ошибочное событие не сбрасывает дедупликацию и не меняет состояние", async (t) => {
  const { ch, got } = await open(t);
  await post(ch.url, ch.token, '{"state":"working","source":"hook"}');
  await post(ch.url, ch.token, '{"state":"bogus","source":"hook"}');
  await post(ch.url, ch.token, '{"state":"working","source":"hook"}');
  assert.deepEqual(got.map((u) => u.state), ["working"]);
});

test("сбой обработчика не роняет канал и даёт 204", async (t) => {
  const orig = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = orig;
  });
  const ch = await startAgentHooks({
    onState: () => {
      throw new Error("boom");
    },
  });
  t.after(() => ch.close());
  assert.equal((await post(ch.url, ch.token, '{"state":"working","source":"hook"}')).status, 204);
  assert.equal((await post(ch.url, ch.token, '{"state":"finished","source":"hook"}')).status, 204);
});

test("close: старые запросы не вызывают callback, повторный close безопасен", async (t) => {
  const { ch, got } = await open(t);
  await post(ch.url, ch.token, '{"state":"working","source":"hook"}');
  ch.close();
  ch.close();
  await assert.rejects(post(ch.url, ch.token, '{"state":"finished","source":"hook"}'));
  assert.deepEqual(got.map((u) => u.state), ["working"]);
});

test("abort закрывает канал", async (t) => {
  const ac = new AbortController();
  const { ch, got } = await open(t, ac.signal);
  ac.abort();
  await assert.rejects(post(ch.url, ch.token, '{"state":"working","source":"hook"}'));
  assert.deepEqual(got, []);
});

test("уже отменённый сигнал — отказ запуска канала", async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(startAgentHooks({ onState: () => {}, signal: ac.signal }), /отменён/);
});

test("launcher доставляет событие и ничего не пишет в stdout", async (t) => {
  const { ch, got } = await open(t);
  const r = await runAgentHookLauncher(["permission", "--prompt", "секрет"], agentHookEnv(ch));
  assert.deepEqual(r, { code: 0, stdout: "" });
  assert.deepEqual(got, [{ state: "permission", source: "hook" }]);
});

test("launcher: недоступный сервер, нет окружения, неизвестное состояние — код 0, пустой stdout, без бросания", async (t) => {
  const { ch } = await open(t);
  const env = agentHookEnv(ch);
  ch.close();
  assert.deepEqual(await runAgentHookLauncher(["working"], env), { code: 0, stdout: "" });
  assert.equal(await sendAgentHook({ state: "working", source: "hook" }, env), false);
  assert.equal(await sendAgentHook({ state: "working", source: "hook" }, {}), false);
  assert.deepEqual(await runAgentHookLauncher(["nonsense"], env), { code: 0, stdout: "" });
});

test("launcher: зависший сервер обрывается по таймауту", async (t) => {
  const http = await import("node:http");
  const srv = http.createServer(() => {});
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    srv.close();
    srv.closeAllConnections();
  });
  const port = (srv.address() as import("node:net").AddressInfo).port;
  const t0 = Date.now();
  const ok = await sendAgentHook(
    { state: "working", source: "hook" },
    agentHookEnv({ url: `http://127.0.0.1:${port}/`, token: "t" }),
    { timeoutMs: 100 },
  );
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 < 3000);
});

test("launcher не шлёт токен на не-loopback адрес", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  for (const url of ["http://example.com/", "https://127.0.0.1/", "http://localhost:1/", "garbage"]) {
    assert.equal(await sendAgentHook({ state: "working", source: "hook" }, agentHookEnv({ url, token: "t" }), { fetchImpl }), false);
  }
  assert.equal(called, false);
});

test("токен идёт в заголовке, а не в теле и не в аргументах", async () => {
  let seen: RequestInit | undefined;
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    seen = init;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const env = agentHookEnv({ url: "http://127.0.0.1:9/", token: "tok-123" });
  assert.equal(await sendAgentHook({ state: "finished", source: "hook" }, env, { fetchImpl }), true);
  assert.equal((seen?.headers as Record<string, string>).authorization, "Bearer tok-123");
  assert.equal(seen?.body, '{"state":"finished","source":"hook"}');
  assert.ok(AGENT_HOOK_TOKEN_ENV.startsWith("SHEBERHANA_"));
});
