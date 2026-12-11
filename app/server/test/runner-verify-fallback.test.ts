import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Model } from "@sheberhana/shared";
import { pickVerifier } from "../src/runner/pick-agent.ts";
import type { PickCandidate } from "../src/runner/pick-agent.ts";

const rev = (id: number, engine: string, model?: string, extra: Partial<PickCandidate> = {}): PickCandidate => ({
  agent: { id, name: `r${id}`, role: "reviewer", engine, ...(model ? { model } : {}), allowed_commands: [] },
  installed: true,
  ...extra,
});
const mdl = (id: number, model_id: string, tier: Model["tier"], extra: Partial<Model> = {}): Model => ({
  id, provider: "anthropic", model_id, engine: "claude", name: model_id, tier, connection: "cli",
  price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0, ...extra,
});
const exec = { engine: "claude", model: "opus" };
const catalog = [mdl(1, "opus", "mid"), mdl(2, "sonnet", "mid"), mdl(3, "fable", "strong")];

test("нет другого движка — тот же движок другой моделью из каталога, причина называет запасной", () => {
  const r = pickVerifier([rev(1, "claude", "opus")], exec, catalog);
  assert.equal(r.agent?.agent.model, "sonnet");
  assert.equal(r.agent?.agent.id, 1);
  assert.match(r.reason, /запасной/);
});

test("другой движок предпочтительнее запасного", () => {
  const r = pickVerifier([rev(1, "claude", "opus"), rev(2, "codex")], exec, catalog);
  assert.equal(r.agent?.agent.id, 2);
  assert.doesNotMatch(r.reason, /запасной/);
});

test("запасной: другой движок под лимитом — берётся тот же движок другой моделью", () => {
  const r = pickVerifier([rev(1, "claude", "opus"), rev(2, "codex", undefined, { limit_until: "2099-01-01 00:00:00" })], exec, catalog);
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.agent?.agent.model, "sonnet");
});

test("запасная модель никогда не равна модели исполнителя; strong — только если иных нет", () => {
  assert.equal(pickVerifier([rev(1, "claude", "opus")], exec, [mdl(3, "fable", "strong"), mdl(2, "sonnet", "mid")]).agent?.agent.model, "sonnet");
  assert.equal(pickVerifier([rev(1, "claude", "opus")], exec, [mdl(3, "fable", "strong"), mdl(1, "opus", "mid")]).agent?.agent.model, "fable");
  assert.equal(pickVerifier([rev(1, "claude", "opus")], exec, [mdl(1, "opus", "mid")]).agent, null);
  const noModel = pickVerifier([rev(1, "claude")], { engine: "claude" }, catalog);
  assert.notEqual(noModel.agent?.agent.model, undefined);
});

test("модели по ключу API и чужого движка в запасные не берутся", () => {
  const r = pickVerifier([rev(1, "claude", "opus")], exec, [mdl(2, "sonnet", "mid", { connection: "api_key" }), mdl(4, "gpt", "mid", { provider: "openai", engine: "codex" })]);
  assert.equal(r.agent, null);
});

test("нет и запасного — null, причина называет, что пробовали; движок не установлен или под лимитом — тоже", () => {
  const none = pickVerifier([rev(1, "claude", "opus")], exec, []);
  assert.equal(none.agent, null);
  assert.match(none.reason, /на том же движке и модели/);
  assert.match(none.reason, /запасной .*не нашёлся/);
  assert.equal(pickVerifier([rev(1, "claude", "opus", { installed: false })], exec, catalog).agent, null);
  assert.equal(pickVerifier([rev(1, "claude", "opus", { limit_until: "2099-01-01 00:00:00" })], exec, catalog).agent, null);
  assert.equal(pickVerifier([], exec, catalog).reason, "нет агентов-проверяющих");
});
