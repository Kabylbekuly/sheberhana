import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { isSitePath, webDistDir } from "../src/api/site.ts";
import { TOKEN_COOKIE, checkAuthCookie, isOwnOrigin } from "../src/token.ts";

const TOKEN = "t".repeat(64);
const COOKIE = `${TOKEN_COOKIE}=${TOKEN}`;

function makeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-dist-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=root></div>");
  fs.writeFileSync(path.join(dir, "assets", "index-abc123.js"), "console.log(1)");
  fs.writeFileSync(path.join(dir, "assets", "index-abc123.css"), "body{}");
  fs.writeFileSync(path.join(dir, "favicon.svg"), "<svg/>");
  return dir;
}

async function serve(webDist?: string) {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "1.0.0", ...(webDist ? { webDist } : {}) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  return { app, port };
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function req(port: number, urlPath: string, headers: Record<string, string> = {}, method = "GET"): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, path: urlPath, method, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    r.on("error", reject);
    r.end();
  });
}

/** Рукопожатие WebSocket: код ответа (101 — принят); закрытие с 4401 видно уже после 101, поэтому ждём первый кадр. */
function wsHandshake(port: number, headers: Record<string, string>): Promise<{ status: number; closeCode?: number }> {
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: "127.0.0.1",
      port,
      path: "/api/events",
      headers: {
        host: `127.0.0.1:${port}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    r.on("upgrade", (_res, socket, head: Buffer) => {
      let done = false;
      const timer = setTimeout(() => {
        done = true;
        socket.destroy();
        resolve({ status: 101 });
      }, 300);
      const onData = (buf: Buffer) => {
        if (done || buf.length < 4) return;
        // кадр закрытия: opcode 0x8, код — первые 2 байта данных
        if ((buf[0]! & 0x0f) === 0x8) {
          done = true;
          clearTimeout(timer);
          socket.destroy();
          resolve({ status: 101, closeCode: buf.readUInt16BE(2) });
        }
      };
      // кадр может прийти вместе с ответом 101 — в head
      onData(head);
      socket.on("data", onData);
    });
    r.on("response", (res) => resolve({ status: res.statusCode ?? 0 }));
    r.on("error", reject);
    r.end();
  });
}

test("GET / с собранным сайтом — index.html и no-cache; куку с токеном сайт не ставит (вход — sheberhana open)", async () => {
  const { app, port } = await serve(makeDist());
  try {
    const res = await req(port, "/");
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /^text\/html/);
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.match(res.body, /id=root/);
    assert.equal(res.headers["set-cookie"], undefined);
    // свой адрес под любым именем и с Origin — тоже без куки
    const variants: Record<string, string>[] = [{ host: `localhost:${port}` }, { origin: `http://127.0.0.1:${port}` }, {}];
    for (const headers of variants) {
      const r = await req(port, "/", headers);
      assert.equal(r.status, 200);
      assert.equal(r.headers["set-cookie"], undefined, JSON.stringify(headers));
      assert.ok(!r.body.includes(TOKEN));
    }
  } finally {
    await app.close();
  }
});

test("маршруты сайта (/p/1/board, /login, неизвестный путь) — index.html без куки; чужой Host — тоже", async () => {
  const { app, port } = await serve(makeDist());
  try {
    for (const p of ["/p/1/board?x=1", "/login", "/anything/deep", "/index.html"]) {
      const res = await req(port, p);
      assert.equal(res.status, 200, p);
      assert.match(res.body, /id=root/);
      assert.equal(res.headers["set-cookie"], undefined, p);
      const head = await req(port, p, {}, "HEAD");
      assert.equal(head.headers["set-cookie"], undefined, `HEAD ${p}`);
    }
    const evil = await req(port, "/", { host: `evil.example:${port}` });
    assert.equal(evil.status, 200);
    assert.equal(evil.headers["set-cookie"], undefined);
  } finally {
    await app.close();
  }
});

test("ассеты — верный content-type и долгий кэш; пропавший ассет — 404; выход за папку — нет", async () => {
  const { app, port } = await serve(makeDist());
  try {
    const js = await req(port, "/assets/index-abc123.js");
    assert.equal(js.status, 200);
    assert.match(String(js.headers["content-type"]), /^text\/javascript/);
    assert.match(String(js.headers["cache-control"]), /immutable/);
    assert.equal(js.body, "console.log(1)");
    assert.equal(js.headers["set-cookie"], undefined);
    const css = await req(port, "/assets/index-abc123.css");
    assert.match(String(css.headers["content-type"]), /^text\/css/);
    const svg = await req(port, "/favicon.svg");
    assert.equal(svg.headers["content-type"], "image/svg+xml");
    assert.equal(svg.headers["cache-control"], "no-cache");
    assert.equal((await req(port, "/assets/nope.js")).status, 404);
    // .. и %2e%2e не выводят за папку сборки: либо отказ, либо index.html
    for (const p of ["/../../../etc/passwd", "/assets/%2e%2e/%2e%2e/%2e%2e/etc/passwd", "/%2e%2e%2fetc%2fpasswd"]) {
      const r = await req(port, p);
      assert.doesNotMatch(r.body, /root:/, p);
    }
    // HEAD отдаёт заголовки
    const head = await req(port, "/", {}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
  } finally {
    await app.close();
  }
});

test("/api по куке со своим Host — 200; чужой Host или Origin — 403; без куки и заголовка — 401", async () => {
  const { app, port } = await serve(makeDist());
  try {
    assert.equal((await req(port, "/api/health", { cookie: COOKIE })).status, 200);
    assert.equal((await req(port, "/api/health", { cookie: `a=b; ${COOKIE}`, host: `localhost:${port}` })).status, 200);
    assert.equal(
      (await req(port, "/api/health", { cookie: COOKIE, origin: `http://127.0.0.1:${port}` })).status,
      200,
    );
    const badHost = await req(port, "/api/health", { cookie: COOKIE, host: `evil.example:${port}` });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).error, "forbidden");
    assert.equal((await req(port, "/api/health", { cookie: COOKIE, host: "127.0.0.1:1" })).status, 403);
    assert.equal((await req(port, "/api/health", { cookie: COOKIE, origin: "http://evil.example" })).status, 403);
    assert.equal((await req(port, "/api/health", { cookie: COOKIE, origin: "null" })).status, 403);
    assert.equal((await req(port, "/api/health")).status, 401);
    assert.equal((await req(port, "/api/health", { cookie: `${TOKEN_COOKIE}=wrong` })).status, 401);
    // Bearer — как раньше, Host не проверяется
    assert.equal(
      (await req(port, "/api/health", { authorization: `Bearer ${TOKEN}`, host: "anything" })).status,
      200,
    );
    // неизвестный /api — JSON 404, а не index.html; /mcp по куке не пускает
    const nf = await req(port, "/api/nope", { authorization: `Bearer ${TOKEN}` });
    assert.equal(nf.status, 404);
    assert.equal(JSON.parse(nf.body).error, "not_found");
    assert.equal((await req(port, "/mcp", { cookie: COOKIE })).status, 401);
  } finally {
    await app.close();
  }
});

test("WebSocket /api/events по куке со своего адреса — принят; с чужим Origin или без куки — закрыт 4401", async () => {
  const { app, port } = await serve(makeDist());
  try {
    const ok = await wsHandshake(port, { cookie: COOKIE, origin: `http://127.0.0.1:${port}` });
    assert.equal(ok.status, 101);
    assert.equal(ok.closeCode, undefined);
    const evil = await wsHandshake(port, { cookie: COOKIE, origin: "http://evil.example" });
    assert.equal(evil.closeCode, 4401);
    const evilHost = await wsHandshake(port, { cookie: COOKIE, host: `evil.example:${port}` });
    assert.equal(evilHost.closeCode, 4401);
    const none = await wsHandshake(port, {});
    assert.equal(none.closeCode, 4401);
  } finally {
    await app.close();
  }
});

test("без сборки — API работает, / отвечает 503 понятным текстом", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-nodist-"));
  for (const dist of [undefined, empty]) {
    const { app, port } = await serve(dist);
    try {
      const res = await req(port, "/");
      assert.equal(res.status, 503);
      assert.match(String(res.headers["content-type"]), /^text\/plain/);
      assert.match(res.body, /сайт не собран: npm run build в app\//);
      assert.equal(res.headers["set-cookie"], undefined);
      assert.equal((await req(port, "/p/1/board")).status, 503);
      assert.equal((await req(port, "/api/health", { authorization: `Bearer ${TOKEN}` })).status, 200);
      assert.equal((await req(port, "/api/health")).status, 401);
    } finally {
      await app.close();
    }
  }
});

test("isSitePath: GET/HEAD вне /api и /mcp", () => {
  assert.ok(isSitePath("GET", "/"));
  assert.ok(isSitePath("HEAD", "/p/1/board"));
  assert.ok(isSitePath("GET", "/apiary"));
  assert.ok(!isSitePath("POST", "/"));
  assert.ok(!isSitePath("GET", "/api"));
  assert.ok(!isSitePath("GET", "/api/health?x=1"));
  assert.ok(!isSitePath("GET", "/mcp"));
});

test("webDistDir: SHEBERHANA_WEB_DIST главнее, по умолчанию — app/web/dist", () => {
  assert.equal(webDistDir({ SHEBERHANA_WEB_DIST: "/tmp/x" }), path.resolve("/tmp/x"));
  assert.ok(webDistDir({}).endsWith(path.join("web", "dist")));
});

test("checkAuthCookie и isOwnOrigin: границы", () => {
  assert.ok(!checkAuthCookie(undefined, TOKEN));
  assert.ok(!checkAuthCookie("", TOKEN));
  assert.ok(!checkAuthCookie(COOKIE, ""));
  assert.ok(!checkAuthCookie(`x${COOKIE}`, TOKEN));
  assert.ok(checkAuthCookie(`a=1;${COOKIE}`, TOKEN));
  assert.ok(isOwnOrigin({ host: "127.0.0.1:4310" }, 4310));
  assert.ok(isOwnOrigin({ host: "LOCALHOST:4310", origin: "http://localhost:4310" }, 4310));
  assert.ok(!isOwnOrigin({ host: "127.0.0.1:4310" }, undefined));
  assert.ok(!isOwnOrigin({}, 4310));
  assert.ok(!isOwnOrigin({ host: "127.0.0.1" }, 4310));
  assert.ok(!isOwnOrigin({ host: "127.0.0.1:4310", origin: "https://127.0.0.1:4310" }, 4310));
});
