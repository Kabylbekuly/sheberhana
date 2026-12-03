import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createClaudeApiProxy, type ClaudeApiProxy } from "../src/engines/claude-api-proxy.ts";

const KEY = "sk-ant-api03-PROXYsecret42";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type T = { after(fn: () => void | Promise<void>): void };

/** Поддельный Anthropic: записывает запросы; ответ задаёт `respond`. */
async function fakeUpstream(t: T, respond?: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = [];
  const closed: string[] = [];
  const server = http.createServer((req, res) => {
    const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: "" };
    seen.push(s);
    req.on("close", () => {
      if (!req.complete) closed.push(s.url);
    });
    if (respond) return respond(req, res, s);
    req.setEncoding("utf8");
    req.on("data", (c: string) => (s.body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "x-up": "1" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, closed };
}

function keyFile(t: T, content: string | null = KEY): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-claude-proxy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = path.join(root, "anthropic-key");
  if (content !== null) {
    fs.writeFileSync(f, content);
    fs.chmodSync(f, 0o600);
  }
  return f;
}

function proxyFor(t: T, file: string, upstream: string): ClaudeApiProxy {
  const p = createClaudeApiProxy({ keyFile: file, upstream });
  t.after(() => p.close());
  return p;
}

/** Сырой запрос к прокси (fetch не даёт отправить «//» в пути и оборвать тело). */
function raw(
  base: string,
  opts: { method?: string; path: string; headers?: http.OutgoingHttpHeaders; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: u.port, method: opts.method ?? "POST", path: opts.path, headers: opts.headers, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

test("прокси: сервер поднимается лениво на 127.0.0.1, адрес один и тот же", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const a = await p.url();
  assert.match(a, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await p.url(), a);
  assert.match(p.issue(), /^[0-9a-f]{64}$/);
  assert.notEqual(p.issue(), p.issue());
});

test("прокси: токен запуска → запрос в upstream с x-api-key из файла, без исходных x-api-key/authorization/host", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t, `${KEY}\n`), up.url);
  const base = await p.url();
  const token = p.issue();
  const r = await raw(base, {
    path: "/v1/messages?beta=true",
    headers: {
      "x-api-key": token,
      authorization: `Bearer ${token}`,
      host: "evil.example",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: '{"model":"m"}',
  });
  assert.equal(r.status, 200);
  assert.equal(r.body, '{"ok":true}');
  assert.equal(r.headers["x-up"], "1");
  assert.equal(up.seen.length, 1);
  const s = up.seen[0]!;
  assert.equal(s.method, "POST");
  assert.equal(s.url, "/v1/messages?beta=true");
  assert.equal(s.body, '{"model":"m"}');
  assert.equal(s.headers["x-api-key"], KEY);
  assert.equal(s.headers.authorization, undefined);
  assert.equal(s.headers["anthropic-version"], "2023-06-01");
  assert.equal(s.headers.host, new URL(up.url).host);
  assert.equal(JSON.stringify(s.headers).includes(token), false);
});

test("прокси: токен в Authorization: Bearer тоже принимается", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const r = await raw(await p.url(), { path: "/v1/messages", headers: { authorization: `Bearer ${p.issue()}` }, body: "{}" });
  assert.equal(r.status, 200);
  assert.equal(up.seen[0]!.headers["x-api-key"], KEY);
});

test("прокси: ответ идёт клиенту потоком (SSE), до конца ответа upstream", async (t) => {
  let finish: () => void = () => {};
  const up = await fakeUpstream(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: a\ndata: 1\n\n");
    finish = () => res.end("event: b\ndata: 2\n\n");
  });
  const p = proxyFor(t, keyFile(t), up.url);
  const res = await fetch(`${await p.url()}/v1/messages`, { method: "POST", headers: { "x-api-key": p.issue() }, body: "{}" });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const first = await reader.read();
  assert.equal(dec.decode(first.value), "event: a\ndata: 1\n\n");
  finish();
  let rest = "";
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    rest += dec.decode(c.value);
  }
  assert.equal(rest, "event: b\ndata: 2\n\n");
});

test("прокси: снятый токен, чужой токен, без токена → 401 без подробностей; в upstream не уходит", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  const token = p.issue();
  p.revoke(token);
  for (const headers of [{ "x-api-key": token }, { "x-api-key": "a".repeat(64) }, { "x-api-key": "short" }, { authorization: "Basic x" }, {}]) {
    const r = await raw(base, { path: "/v1/messages", headers, body: "{}" });
    assert.equal(r.status, 401);
    assert.equal(r.body, "");
  }
  assert.equal(up.seen.length, 0);
});

test("прокси: путь не /v1/… → 404, в том числе «//хост/v1/»", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  const token = p.issue();
  for (const pathname of ["/", "/v2/messages", "/v1", "//evil.example/v1/messages", "http://evil.example/v1/messages"]) {
    const r = await raw(base, { path: pathname, headers: { "x-api-key": token }, body: "{}" });
    assert.equal(r.status, 404, pathname);
  }
  assert.equal(up.seen.length, 0);
});

test("прокси: белый список — только POST /v1/messages и /v1/messages/count_tokens, прочий /v1/* → 404", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  const token = p.issue();
  const denied = [
    "/v1/files",
    "/v1/models",
    "/v1/messages/batches",
    "/v1/messages/batches/msgbatch_1/results",
    "/v1/organizations/api_keys",
    "/v1/messages/",
    "/v1/messages/../files",
    "/v1/messages%2F..%2Ffiles",
    "/v1/MESSAGES",
    "/v1/messagesx",
  ];
  for (const pathname of denied) {
    const r = await raw(base, { path: pathname, headers: { "x-api-key": token }, body: "{}" });
    assert.equal(r.status, 404, pathname);
  }
  assert.equal(up.seen.length, 0);

  for (const method of ["GET", "DELETE", "PUT"]) {
    const r = await raw(base, { method, path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
    assert.equal(r.status, 405, method);
  }
  assert.equal(up.seen.length, 0);

  for (const pathname of ["/v1/messages", "/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]) {
    const r = await raw(base, { path: pathname, headers: { "x-api-key": token }, body: "{}" });
    assert.equal(r.status, 200, pathname);
  }
  assert.deepEqual(
    up.seen.map((s) => `${s.method} ${s.url}`),
    ["POST /v1/messages", "POST /v1/messages?beta=true", "POST /v1/messages/count_tokens?beta=true"],
  );
});

test("прокси: без токена — путь вне белого списка → 404, разрешённый путь → 401", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  assert.equal((await raw(base, { path: "/v1/files", body: "{}" })).status, 404);
  assert.equal((await raw(base, { path: "/v1/messages", body: "{}" })).status, 401);
  assert.equal(up.seen.length, 0);
});

test("прокси: нет файла ключа → 503 с причиной; ключ читается на каждый запрос", async (t) => {
  const up = await fakeUpstream(t);
  const file = keyFile(t, null);
  const p = proxyFor(t, file, up.url);
  const base = await p.url();
  const token = p.issue();
  const r = await raw(base, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(r.status, 503);
  assert.equal(r.body, `нет файла ключа ${file} — положите туда ключ API Anthropic и выполните chmod 600 ${file}`);
  assert.equal(up.seen.length, 0);

  fs.writeFileSync(file, "sk-ant-fresh");
  fs.chmodSync(file, 0o600);
  const ok = await raw(base, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(ok.status, 200);
  assert.equal(up.seen[0]!.headers["x-api-key"], "sk-ant-fresh");
});

test("прокси: upstream недоступен → 502 «Anthropic недоступен» без текста исключения", async (t) => {
  // Свободный порт: подняли и закрыли.
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  const p = proxyFor(t, keyFile(t), `http://127.0.0.1:${port}`);
  const r = await raw(await p.url(), { path: "/v1/messages", headers: { "x-api-key": p.issue() }, body: "{}" });
  assert.equal(r.status, 502);
  assert.equal(r.body, "Anthropic недоступен");
});

test("прокси: обрыв клиента посреди тела гасит запрос к upstream, прокси продолжает работать", { timeout: 10_000 }, async (t) => {
  let gotChunk: () => void = () => {};
  const chunk = new Promise<void>((r) => (gotChunk = r));
  const up = await fakeUpstream(t, (req, res) => {
    if (req.url === "/v1/messages") {
      req.once("data", () => gotChunk());
      return;
    }
    req.resume();
    req.on("end", () => res.end("alive"));
  });
  const p = proxyFor(t, keyFile(t), up.url);
  const base = new URL(await p.url());
  const token = p.issue();

  const req = http.request({
    hostname: base.hostname,
    port: base.port,
    method: "POST",
    path: "/v1/messages",
    headers: { "x-api-key": token, "transfer-encoding": "chunked" },
    agent: false,
  });
  req.on("error", () => {});
  req.write('{"part":');
  await chunk;
  req.destroy();

  for (let i = 0; i < 100 && up.closed.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(up.closed, ["/v1/messages"]);

  const after = await raw(base.origin, { path: "/v1/messages/count_tokens", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(after.status, 200);
  assert.equal(after.body, "alive");
});

/** Подменяет http.createServer: запоминает серверы прокси; `failFirstListen` — первый listen падает с EADDRINUSE. */
function trackServers(t: TestContext, failFirstListen = false): http.Server[] {
  const servers: http.Server[] = [];
  const real = http.createServer;
  t.mock.method(http, "createServer", (...args: Parameters<typeof real>) => {
    const s = real(...args);
    servers.push(s);
    if (failFirstListen && servers.length === 1) {
      s.listen = ((..._a: unknown[]) => {
        process.nextTick(() => s.emit("error", Object.assign(new Error("занято"), { code: "EADDRINUSE" })));
        return s;
      }) as typeof s.listen;
    }
    return s;
  });
  return servers;
}

test("прокси: listen упал → url() отклонён с кодом; повторный url() поднимает сервер и работает", async (t) => {
  const up = await fakeUpstream(t);
  const servers = trackServers(t, true);
  const p = proxyFor(t, keyFile(t), up.url);
  await assert.rejects(p.url(), { code: "EADDRINUSE" });
  const base = await p.url();
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(servers.length, 2);
  const r = await raw(base, { path: "/v1/messages", headers: { "x-api-key": p.issue() }, body: "{}" });
  assert.equal(r.status, 200);
});

test("прокси: ошибка сервера после старта не роняет процесс и не поднимает второй сервер", async (t) => {
  const up = await fakeUpstream(t);
  const servers = trackServers(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  // Два раза: с once второй emit остался бы без обработчика и бросил исключение.
  servers[0]!.emit("error", new Error("сбой"));
  servers[0]!.emit("error", new Error("сбой"));
  assert.equal(await p.url(), base);
  assert.equal(servers.length, 1);
  const r = await raw(base, { path: "/v1/messages", headers: { "x-api-key": p.issue() }, body: "{}" });
  assert.equal(r.status, 200);
});

test("прокси: close() — старый адрес не принимает запросы, токены сняты, url() поднимает новый сервер", async (t) => {
  const up = await fakeUpstream(t);
  const p = proxyFor(t, keyFile(t), up.url);
  const base = await p.url();
  const token = p.issue();
  assert.equal((await raw(base, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" })).status, 200);
  await p.close();
  await assert.rejects(raw(base, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" }), { code: "ECONNREFUSED" });
  const again = await p.url();
  assert.notEqual(again, base);
  const r = await raw(again, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(r.status, 401);
  assert.equal(up.seen.length, 1);
});
