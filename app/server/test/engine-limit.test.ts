import { test } from "node:test";
import assert from "node:assert/strict";
import { detectAuthLost, detectEngineLimit } from "../src/engines/limit.ts";

const now = new Date(2026, 10, 25, 10, 0, 0); // 2026-11-25 10:00, среда
const at = (y: number, m: number, d: number, h: number, mi = 0) => new Date(y, m - 1, d, h, mi, 0);
const until = (text: string) => detectEngineLimit("claude", text, now)?.until;

test("unix-время после |", () => {
  const r = detectEngineLimit("claude", "Claude AI usage limit reached|1764079200", now);
  assert.deepEqual(r?.until, new Date(1764079200 * 1000));
});

test("часы: сегодня и завтра", () => {
  assert.deepEqual(until("5-hour limit reached ∙ resets 3pm"), at(2026, 11, 25, 15));
  assert.deepEqual(until("5-hour limit reached ∙ resets 9am"), at(2026, 11, 26, 9));
  assert.deepEqual(until("You've hit your limit · resets 3:30pm (Europe/Moscow)"), at(2026, 11, 25, 15, 30));
  assert.deepEqual(until("session limit reached ∙ resets 12am"), at(2026, 11, 26, 0));
});

test("день недели", () => {
  assert.deepEqual(until("Weekly limit reached ∙ resets Mon 9am"), at(2026, 11, 30, 9));
  assert.deepEqual(until("Weekly limit reached ∙ resets Wed 9am"), at(2026, 12, 2, 9));
  assert.deepEqual(until("Sonnet weekly limit reached ∙ resets Wed 3pm"), at(2026, 11, 25, 15));
});

test("дата: этого года или следующего", () => {
  assert.deepEqual(until("Opus weekly limit reached ∙ resets Dec 7, 1am"), at(2026, 12, 7, 1));
  assert.deepEqual(until("Opus weekly limit reached ∙ resets Oct 7, 1am"), at(2027, 10, 7, 1));
});

test("без времени или не разобрали — until null", () => {
  const r = detectEngineLimit("claude", "usage limit reached", now);
  assert.ok(r);
  assert.equal(r.until, null);
  assert.equal(until("Weekly limit reached ∙ resets soon"), null);
});

test("текст обрезается до 500 символов", () => {
  const r = detectEngineLimit("claude", "usage limit reached " + "x".repeat(600), now);
  assert.equal(r?.text.length, 500);
});

test("все образцы claude", () => {
  for (const t of [
    "usage limit reached",
    "USAGE LIMIT REACHED",
    "You've hit your limit",
    "5-hour limit reached",
    "session limit reached",
    "weekly limit reached",
    "Opus weekly limit reached",
    "Sonnet weekly limit reached",
    "limit reached ∙ resets 3pm",
  ]) assert.ok(detectEngineLimit("claude", t, now), t);
});

test("временные ошибки и чужие движки — null", () => {
  for (const t of ["API Error: 429 rate_limit_error", "overloaded_error", "claude завершился с кодом 1", ""]) {
    assert.equal(detectEngineLimit("claude", t, now), null, t);
  }
  for (const e of ["gemini", "fake"]) {
    assert.equal(detectEngineLimit(e, "Claude AI usage limit reached|1764079200", now), null, e);
  }
});

test("qwen: «used up your weekly credits» — отказ, сброс через дни и часы от текущего момента", () => {
  const text = "You've used up your weekly credits. Your credits are expected to reset in 3 days and 4 hours. Please try again after the reset. (request_id: abc)";
  const r = detectEngineLimit("qwen", text, now);
  assert.ok(r);
  assert.deepEqual(r.until, new Date(now.getTime() + 76 * 3_600_000));
  assert.deepEqual(detectEngineLimit("qwen", "You've used up your credits. Your credits are expected to reset in 1 hour.", now)?.until, at(2026, 11, 25, 11));
  // сырой ответ 402: reset_at — unix-секунды
  assert.deepEqual(detectEngineLimit("qwen", '{"code":"insufficient_quota","quota":{"member_type":"plus","reset_at":1764079200}}', now)?.until, new Date(1764079200 * 1000));
  // без времени сброса — until null (исполнитель возьмёт окно движка)
  assert.equal(detectEngineLimit("qwen", "You've used up your credits.", now)?.until, null);
  // временный 429 — не отказ по лимиту
  assert.equal(detectEngineLimit("qwen", "Rate limit exceeded, please retry", now), null);
});

test("слетевший вход qwen — не лимит, а отказ по входу; цвет терминала убран", () => {
  const lost = "session_changed: Your login credentials are no longer valid. Run /auth to sign in again.";
  const unknown = `${String.fromCharCode(27)}[31mUnknown model "qwen4-max". Run --list-models to see available models.${String.fromCharCode(27)}[0m`;
  assert.equal(detectEngineLimit("qwen", lost, now), null);
  assert.equal(detectAuthLost("qwen", lost), lost);
  assert.equal(detectAuthLost("qwen", unknown), 'Unknown model "qwen4-max". Run --list-models to see available models.');
  assert.equal(detectAuthLost("qwen", "You've used up your weekly credits."), null);
  assert.equal(detectAuthLost("codex", lost), null);
});
