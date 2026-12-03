import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TG_TEXT_MAX,
  agentSignature,
  markdownToTelegramHtml,
  renderChunks,
  scrubOutgoing,
  splitText,
  topicName,
} from "../src/rooms/telegram-format.ts";

// SPR-45-SERVER-TG_ROOM_BRIDGE: текст чата → HTML Telegram, фильтр секретов, нарезка по 4096.

test("Markdown → HTML Telegram: разметка, код, ссылки; теги из текста экранируются", () => {
  assert.equal(markdownToTelegramHtml("**жирный** и *курсив* и _тоже_"), "<b>жирный</b> и <i>курсив</i> и <i>тоже</i>");
  assert.equal(markdownToTelegramHtml("snake_case_name и 2*3*4"), "snake_case_name и 2*3*4");
  assert.equal(markdownToTelegramHtml("`a < b` и <b>x</b>"), "<code>a &lt; b</code> и &lt;b&gt;x&lt;/b&gt;");
  assert.equal(markdownToTelegramHtml("```ts\nconst a = 1 && 2;\n```"), "<pre><code>const a = 1 &amp;&amp; 2;</code></pre>");
  assert.equal(markdownToTelegramHtml("[сайт](https://x.dev/a?b=1&c=2)"), '<a href="https://x.dev/a?b=1&amp;c=2">сайт</a>');
  // кавычка не выходит из атрибута, javascript: — не ссылка
  assert.equal(markdownToTelegramHtml('[x](https://a.b/"onmouseover=1)'), '<a href="https://a.b/&quot;onmouseover=1">x</a>');
  assert.equal(markdownToTelegramHtml("[x](javascript:alert(1))"), "[x](javascript:alert(1))");
  assert.equal(markdownToTelegramHtml("# Заголовок"), "<b>Заголовок</b>");
});

test("нарезка: куски не длиннее 4096, подпись только в первом, текст не теряется", () => {
  const line = "строка с & и < для раздувания\n";
  const long = line.repeat(400);
  const chunks = renderChunks("<b>Айгерим:</b>", long);
  assert.ok(chunks.length > 2);
  for (const c of chunks) assert.ok(c.length <= TG_TEXT_MAX, `кусок ${c.length}`);
  assert.ok(chunks[0]!.startsWith("<b>Айгерим:</b>\n"));
  assert.ok(!chunks[1]!.includes("Айгерим"));
  const count = chunks.join("").split("раздувания").length - 1;
  assert.equal(count, 400);
  // слово без пробелов длиннее предела — режется посреди
  assert.deepEqual(
    splitText("a".repeat(10), 4).map((s) => s.length),
    [4, 4, 2],
  );
  assert.ok(renderChunks("", "&".repeat(10_000)).every((c) => c.length <= TG_TEXT_MAX));
});

test("фильтр исходящего: токены, секреты, ~/.sheberhana, .env; обычный текст не трогается", () => {
  const s = scrubOutgoing(
    [
      "бот 123456789:AAFakeTokenForTestsOnly_abcdefghijk",
      "Authorization: Bearer abcdef123456",
      "ключ sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "cat ~/.sheberhana/token; ls $HOME/.sheberhana",
      "OPENAI_API_KEY=sk-xyz",
      "export DB_PASSWORD = hunter2",
      "в репозитории .sheberhana/WORKFLOW.md — правила",
    ].join("\n"),
    { secrets: ["my-service-token"], home: "/Users/admin" },
  );
  assert.ok(!/AAFake|abcdef123456|sk-ant|~\/\.sheberhana|\$HOME\/\.sheberhana|sk-xyz|hunter2/.test(s), s);
  assert.match(s, /OPENAI_API_KEY=\[скрыто\]/);
  assert.match(s, /\.sheberhana\/WORKFLOW\.md — правила/);
  assert.equal(scrubOutgoing("пароль my-service-token", { secrets: ["my-service-token"] }), "пароль [скрыто]");
  assert.equal(scrubOutgoing("/Users/admin/.sheberhana/sheberhana.db", { home: "/Users/admin" }), "[скрыто]");
});

test("название темы форума и подпись агента", () => {
  assert.equal(topicName("BUG-12", "Не работает  авторизация"), "BUG-12 · Не работает авторизация");
  assert.equal(topicName("T-1", "x".repeat(300)).length, 128);
  assert.equal(agentSignature("аналитик", "claude-sonnet-4-5", "a"), "Аналитик · Sonnet");
  assert.equal(agentSignature("техлид", "claude-opus-4-1", "a"), "Техлид · Opus");
  assert.equal(agentSignature("разработчик", null, "dev-a"), "Разработчик · dev-a");
});
