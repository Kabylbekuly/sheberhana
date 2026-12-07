import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { EngineModelsDiscoverySchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerModels } from "../src/api/models.ts";
import {
  modelLister,
  parseAgyModels,
  parseCodexModels,
  parseQwenModels,
  withModelLists,
} from "../src/engines/list-models.ts";
import type { EngineAdapter, ListedModel } from "../src/engines/types.ts";

test("codex debug models: slug и display_name, скрытые модели пропущены", () => {
  const out = parseCodexModels(
    JSON.stringify({
      models: [
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list" },
        { slug: "gpt-reserve", display_name: "GPT-Reserve", visibility: "hide" },
        { slug: "gpt-6-astra", visibility: "list" },
        { display_name: "без slug" },
      ],
    }),
  );
  assert.deepEqual(out, [
    { model_id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
    { model_id: "gpt-6-astra", name: "gpt-6-astra" },
  ]);
  assert.throws(() => parseCodexModels("{}"), /models/);
});

test("agy models: id<TAB>имя, строка «Fetching…» пропущена", () => {
  const out = parseAgyModels(
    "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n\n",
  );
  assert.deepEqual(out, [
    { model_id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { model_id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  ]);
});

test("qwen --list-models: «Имя (провайдер/id)» → id без провайдера", () => {
  const out = parseQwenModels("MODEL\nQwen4-Max (qwen-subscription/qwen4-max)\nQwen3.8-Flash (qwen-subscription/qwen3.8-flash)\n");
  assert.deepEqual(out, [
    { model_id: "qwen4-max", name: "Qwen4-Max" },
    { model_id: "qwen3.8-flash", name: "Qwen3.8-Flash" },
  ]);
});

test("modelLister: повторы убраны; код ≠ 0 и пустой список — ошибка с хвостом вывода", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-list-models-"));
  const ok = path.join(dir, "ok.sh");
  fs.writeFileSync(ok, "#!/bin/sh\nprintf 'a\\tA\\na\\tA\\nb\\tB\\n'\n", { mode: 0o755 });
  const bad = path.join(dir, "bad.sh");
  fs.writeFileSync(bad, "#!/bin/sh\necho 'нет входа' >&2\nexit 3\n", { mode: 0o755 });
  assert.deepEqual(await modelLister(ok, [], parseAgyModels)(), [
    { model_id: "a", name: "A" },
    { model_id: "b", name: "B" },
  ]);
  await assert.rejects(modelLister(bad, [], parseAgyModels)(), /нет входа/);
  const empty = path.join(dir, "empty.sh");
  fs.writeFileSync(empty, "#!/bin/sh\necho 'Warning: no models available.' >&2\n", { mode: 0o755 });
  await assert.rejects(modelLister(empty, [], parseQwenModels)(), /CLI не вернул моделей: Warning: no models available\./);
});

test("withModelLists: список у codex, antigravity и qwen; claude без него", () => {
  const stub = (name: string): EngineAdapter => ({ name, async *run() {} });
  const out = withModelLists({ claude: stub("claude"), codex: stub("codex"), antigravity: stub("antigravity"), qwen: stub("qwen") });
  assert.equal(out.claude!.listModels, undefined);
  assert.equal(typeof out.codex!.listModels, "function");
  assert.equal(typeof out.antigravity!.listModels, "function");
  assert.equal(typeof out.qwen!.listModels, "function");
  assert.equal(out.codex!.name, "codex");
});

test("GET /api/models/discover: только модели не из каталога; ошибка и движок без списка — отдельно", async () => {
  const listed = (models: ListedModel[]): EngineAdapter["listModels"] => async () => models;
  const engines: Record<string, EngineAdapter> = {
    claude: { name: "claude", async *run() {} },
    codex: {
      name: "codex",
      async *run() {},
      listModels: listed([
        { model_id: "gpt-6-astra", name: "GPT-6-Astra" },
        { model_id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
      ]),
    },
    qwen: {
      name: "qwen",
      async *run() {},
      listModels: async () => {
        throw new Error("qwen: не выполнен вход");
      },
    },
  };
  const app = Fastify();
  registerErrorHandler(app);
  registerModels(app, { db: openDb(":memory:"), engines });
  const res = await app.inject({ method: "GET", url: "/api/models/discover" });
  assert.equal(res.statusCode, 200);
  const list = res.json().map((d: unknown) => EngineModelsDiscoverySchema.parse(d));
  assert.deepEqual(list, [
    { engine: "claude", supported: false, total: 0, fresh: [] },
    { engine: "codex", supported: true, total: 2, fresh: [{ provider: "openai", model_id: "gpt-6.2-sol", name: "GPT-6.2-Sol" }] },
    { engine: "qwen", supported: true, error: "qwen: не выполнен вход", total: 0, fresh: [] },
  ]);
});
