import { test } from "node:test";
import assert from "node:assert/strict";
import { createTelegramOutbox, retryAfterSec } from "../src/rooms/telegram-outbox.ts";

// SPR-45-SERVER-TG_ROOM_BRIDGE: очередь отправки в группы — порядок, предел в минуту, 429, сбой не ломает очередь.

function harness(fail: (method: string, n: number) => Error | null = () => null) {
  let clock = 0;
  const sleeps: number[] = [];
  const calls: { method: string; body: Record<string, unknown>; at: number }[] = [];
  const logs: string[] = [];
  const outbox = createTelegramOutbox({
    api: {
      async callApi<T>(method: string, body: Record<string, unknown>): Promise<T> {
        calls.push({ method, body, at: clock });
        const err = fail(method, calls.length);
        if (err) throw err;
        return { message_id: calls.length } as T;
      },
    },
    perMinute: 3,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (m) => logs.push(m),
  });
  return { outbox, calls, sleeps, logs };
}

test("по порядку и не больше perMinute в минуту на группу; другая группа — своя очередь", async () => {
  const h = harness();
  for (let i = 0; i < 5; i++) h.outbox.enqueue({ chat_id: 1, method: "sendMessage", body: () => ({ n: i }) });
  h.outbox.enqueue({ chat_id: 2, method: "sendMessage", body: () => ({ n: "other" }) });
  await h.outbox.idle();
  const g1 = h.calls.filter((c) => c.body.n !== "other");
  assert.deepEqual(g1.map((c) => c.body.n), [0, 1, 2, 3, 4]);
  assert.deepEqual(g1.map((c) => c.at), [0, 0, 0, 60_000, 60_000]);
  assert.equal(h.calls.find((c) => c.body.n === "other")!.at, 0);
  assert.equal(h.outbox.pending(), 0);
});

test("429 — пауза retry_after и повтор; другая ошибка — в журнал, следующее сообщение уходит", async () => {
  const h = harness((method, n) =>
    n === 1 ? new Error("sendMessage: Too Many Requests: retry after 7") : method === "bad" ? new Error("bad: Bad Request: chat not found") : null,
  );
  const sent: unknown[] = [];
  const failed: unknown[] = [];
  h.outbox.enqueue({ chat_id: 1, method: "sendMessage", body: () => ({ a: 1 }), onSent: (r) => sent.push(r) });
  h.outbox.enqueue({ chat_id: 1, method: "bad", body: () => ({}), onFailed: (e) => failed.push(e) });
  h.outbox.enqueue({ chat_id: 1, method: "skip", body: () => null });
  h.outbox.enqueue({ chat_id: 1, method: "sendMessage", body: () => ({ a: 2 }), onSent: (r) => sent.push(r) });
  await h.outbox.idle();
  // 7 с по 429, дальше — ожидание окна (perMinute 3: четвёртая отправка за минуту)
  assert.deepEqual(h.sleeps, [7000, 53_000]);
  assert.deepEqual(h.calls.map((c) => c.method), ["sendMessage", "sendMessage", "bad", "sendMessage"]);
  assert.equal(sent.length, 2);
  assert.equal(failed.length, 1);
  assert.ok(h.logs.some((l) => l.includes("chat not found")));
});

test("429 без конца — после maxRetries сдаётся; retryAfterSec разбирает текст ошибки", async () => {
  const h = harness(() => new Error("x: Too Many Requests: retry after 2"));
  let failed = 0;
  h.outbox.enqueue({ chat_id: 1, method: "sendMessage", body: () => ({}), onFailed: () => failed++ });
  await h.outbox.idle();
  assert.equal(h.calls.length, 6);
  assert.equal(failed, 1);
  assert.equal(retryAfterSec(new Error("Too Many Requests: retry after 15")), 15);
  assert.equal(retryAfterSec(new Error("HTTP 429")), 1);
  assert.equal(retryAfterSec(new Error("Bad Request")), null);
});
