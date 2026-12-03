import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  DOC_QUOTE_HEAD,
  WORK_DOC_EXCERPT_MAX,
  docQuoteChatTitle,
  docQuoteDraft,
  docQuoteUrl,
} from "../src/index.ts";

test("docQuoteUrl: с абзацем (включая 0) и без", () => {
  assert.equal(docQuoteUrl(3, 17, 5), "/p/3/docs/17?para=5");
  assert.equal(docQuoteUrl(3, 17, 0), "/p/3/docs/17?para=0");
  assert.equal(docQuoteUrl(3, 17, null), "/p/3/docs/17");
});

test("docQuoteChatTitle: одна строка, обрезка до CHAT_TITLE_MAX", () => {
  assert.equal(docQuoteChatTitle("План\n  работ"), "Обсуждение: План работ");
  const t = docQuoteChatTitle("я".repeat(500));
  assert.equal(t.length, CHAT_TITLE_MAX);
  assert.ok(t.endsWith("…") && t.startsWith("Обсуждение: я"));
});

test("docQuoteDraft: многострочный абзац цитатой, номер абзаца с единицы, две пустые строки в конце", () => {
  const d = docQuoteDraft({ pid: 3, docId: 17, title: "План", para: 2, text: "первая\r\n\r\nтретья\rчетвёртая" });
  assert.equal(d, `${DOC_QUOTE_HEAD} [«План»](/p/3/docs/17?para=2), абзац 3:\n\n> первая\n>\n> третья\n> четвёртая\n\n\n`);
});

test("docQuoteDraft: без абзаца — без хвоста", () => {
  const d = docQuoteDraft({ pid: 3, docId: 17, title: "План", para: null, text: "текст" });
  assert.ok(d.startsWith(`${DOC_QUOTE_HEAD} [«План»](/p/3/docs/17):\n\n> текст`), d);
});

test("docQuoteDraft: якоря вырезаны, прочие комментарии остаются", () => {
  const d = docQuoteDraft({ pid: 1, docId: 2, title: "Д", para: 0, text: "Сделать кэш <!--sheber:SPR-9-A-->\nа <!--x--> тут" });
  assert.doesNotMatch(d, /sheber:/);
  assert.ok(d.includes("> Сделать кэш\n> а <!--x--> тут"), d);
});

test("docQuoteDraft: [ и ] в названии экранированы, название в одну строку", () => {
  const d = docQuoteDraft({ pid: 1, docId: 2, title: "План [v2]\nчерновик", para: 1, text: "т" });
  assert.ok(d.startsWith(`${DOC_QUOTE_HEAD} [«План \\[v2\\] черновик»](/p/1/docs/2?para=1), абзац 2:`), d);
});

test("docQuoteDraft: длинный текст обрезается до WORK_DOC_EXCERPT_MAX с «…», итог в пределах CHAT_TEXT_MAX", () => {
  const long = docQuoteDraft({ pid: 1, docId: 2, title: "Д", para: 0, text: "ж".repeat(WORK_DOC_EXCERPT_MAX + 100) });
  assert.equal(long.split("\n")[2], `> ${"ж".repeat(WORK_DOC_EXCERPT_MAX - 1)}…`);
  const exact = docQuoteDraft({ pid: 1, docId: 2, title: "Д", para: 0, text: "ж".repeat(WORK_DOC_EXCERPT_MAX) });
  assert.ok(!exact.includes("…"));
  const many = docQuoteDraft({ pid: 1, docId: 2, title: "Т".repeat(100), para: 0, text: "\n".repeat(WORK_DOC_EXCERPT_MAX) });
  assert.ok(many.length <= CHAT_TEXT_MAX, String(many.length));
  assert.ok(many.endsWith("\n\n\n"));
});
