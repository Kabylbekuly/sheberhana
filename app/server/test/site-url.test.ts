import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { SITE_URL_HINT, publicSiteUrl, siteUrlStatus } from "../src/overview/site-url.ts";

// Проверка адреса сайта для людей (SPR-50-SERVER-SITE_URL_CHECK): отсечение локальных адресов и сводки без ссылок.

test("publicSiteUrl: пустые, невалидные, не-http(s) и локальные адреса возвращают null", () => {
  for (const raw of [
    undefined,
    null,
    "",
    "   ",
    "not-a-url",
    "https://",
    "ftp://mac.tail1.ts.net",
    "javascript:alert(1)",
    "http://127.0.0.1:4310",
    "http://127.0.0.1",
    "http://127.0.0.1:4310/",
    "http://127.0.0.2:4310",
    "http://localhost:4310",
    "https://LOCALHOST/",
    "http://localhost.:4310",
    "http://app.localhost:4310",
    "http://[::1]:4310",
    "https://[::1]/",
    "http://[0:0:0:0:0:0:0:1]:4310",
    "http://0.0.0.0:4310",
    "http://[::]:4310",
    "http://[::ffff:127.0.0.1]:4310",
  ]) {
    assert.equal(publicSiteUrl(raw), null, `ожидался null для ${String(raw)}`);
  }
});

test("publicSiteUrl: tailnet и внешние адреса нормализуются без хвостового слэша", () => {
  assert.equal(publicSiteUrl("https://mac.tail1234.ts.net"), "https://mac.tail1234.ts.net");
  assert.equal(publicSiteUrl("https://mac.tail1234.ts.net/"), "https://mac.tail1234.ts.net");
  assert.equal(publicSiteUrl("  https://mac.tail1234.ts.net///  "), "https://mac.tail1234.ts.net");
  assert.equal(publicSiteUrl("https://sheberhana.example.com:8443/app/"), "https://sheberhana.example.com:8443/app");
  assert.equal(publicSiteUrl("http://100.64.0.1:4310"), "http://100.64.0.1:4310");
  // внешние домены, содержащие подстроку localhost или 127.0.0.1, не путаются с локальной машиной
  assert.equal(publicSiteUrl("https://localhost.example.com"), "https://localhost.example.com");
  assert.equal(publicSiteUrl("https://127.0.0.1.nip.io"), "https://127.0.0.1.nip.io");
});

test("siteUrlStatus: показывает настроенный адрес, признак доступности и подсказку с примером tailnet", () => {
  assert.match(SITE_URL_HINT, /https:\/\/<машина>\.<tailnet>\.ts\.net/);
  assert.match(SITE_URL_HINT, /SHEBERHANA_SITE_URL/);

  assert.deepEqual(siteUrlStatus(undefined), {
    site_url: null,
    site_url_public: false,
    site_url_hint: SITE_URL_HINT,
  });
  assert.deepEqual(siteUrlStatus("   "), {
    site_url: null,
    site_url_public: false,
    site_url_hint: SITE_URL_HINT,
  });
  assert.deepEqual(siteUrlStatus("http://127.0.0.1:4310/"), {
    site_url: "http://127.0.0.1:4310",
    site_url_public: false,
    site_url_hint: SITE_URL_HINT,
  });
  assert.deepEqual(siteUrlStatus("http://[::1]:4310"), {
    site_url: "http://[::1]:4310",
    site_url_public: false,
    site_url_hint: SITE_URL_HINT,
  });
  assert.deepEqual(siteUrlStatus("https://mac.tail1234.ts.net/"), {
    site_url: "https://mac.tail1234.ts.net",
    site_url_public: true,
    site_url_hint: null,
  });
});

test("сводки чата (api/rooms-digest): при локальном SHEBERHANA_SITE_URL уходят без ссылок на сайт, при tailnet — со ссылками", async (t) => {
  const prev = process.env.SHEBERHANA_SITE_URL;
  t.after(() => {
    if (prev === undefined) delete process.env.SHEBERHANA_SITE_URL;
    else process.env.SHEBERHANA_SITE_URL = prev;
  });

  async function previewWith(envUrl: string | undefined): Promise<string> {
    if (envUrl === undefined) delete process.env.SHEBERHANA_SITE_URL;
    else process.env.SHEBERHANA_SITE_URL = envUrl;
    const db = openDb(":memory:");
    const app = buildApp({ db, token: "t", version: "test", bus: new EventBus(), afterClose: () => db.close() });
    try {
      const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-01 09:00").id;
      const room = ensureProjectRoom(db, pid, "demo", "2026-12-01 09:00:00");
      createTopic(db, {
        room_id: room.id,
        kind: "case",
        title: "Падает вход",
        author: "owner",
        time: nowSecond(new Date(Date.now() - 3_600_000)),
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${pid}/room/digest/preview`,
        headers: { authorization: "Bearer t" },
        payload: { kind: "owner" },
      });
      assert.equal(res.statusCode, 200, res.body);
      return String((res.json() as { text: string }).text);
    } finally {
      await app.close();
    }
  }

  const localText = await previewWith("http://127.0.0.1:4310");
  assert.ok(!localText.includes("127.0.0.1"), localText);
  assert.ok(!localText.includes("]("), localText);
  assert.match(localText, /BUG-1 · Падает вход \(\/p\/\d+\/room\/1\)/);

  const emptyText = await previewWith(undefined);
  assert.ok(!emptyText.includes("]("), emptyText);
  assert.match(emptyText, /BUG-1 · Падает вход \(\/p\/\d+\/room\/1\)/);

  const tailnetText = await previewWith("https://mac.tail1234.ts.net/");
  assert.match(tailnetText, /\[BUG-1 · Падает вход\]\(https:\/\/mac\.tail1234\.ts\.net\/p\/\d+\/room\/1\)/);
});
