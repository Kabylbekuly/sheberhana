import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkCli,
  compareVersions,
  loadCliRequirements,
  parseCliRequirements,
  parseVersion,
  requiredVersion,
  updateCommand,
} from "../src/engines/cli-requirements.ts";

const req = parseCliRequirements({
  codex: {
    update_command: "upd",
    rules: [
      { model_id: "gpt-5*", min_version: "0.10.0" },
      { model_id: "gpt-5-codex", min_version: "0.20.1" },
    ],
  },
  agy: { rules: [] },
});

test("parseVersion достаёт x.y.z из строки", () => {
  assert.deepEqual(parseVersion("codex-cli 0.20.1 (build)"), [0, 20, 1]);
  assert.deepEqual(parseVersion("1.2.3-beta.4"), [1, 2, 3]);
  assert.equal(parseVersion("unknown"), null);
  assert.equal(parseVersion("1.2"), null);
});

test("compareVersions: числовое сравнение, суффиксы, нераспознанное", () => {
  assert.equal(compareVersions("0.9.0", "0.10.0"), -1);
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("1.2.3-beta", "1.2.3"), 0);
  assert.equal(compareVersions("v1.2.3 extra", "1.2.3"), 0);
  assert.equal(compareVersions("abc", "1.0.0"), null);
});

test("requiredVersion: префикс, точное и наибольшее из совпавших", () => {
  assert.equal(requiredVersion("codex", "gpt-5-mini", req), "0.10.0");
  assert.equal(requiredVersion("codex", "gpt-5-codex", req), "0.20.1");
  assert.equal(requiredVersion("codex", "other", req), null);
  assert.equal(requiredVersion("agy", "x", req), null);
  assert.equal(requiredVersion("nope", "x", req), null);
});

test("checkCli: устаревшая, подходящая, нераспознанная", () => {
  assert.deepEqual(checkCli("codex", "codex-cli 0.9.5", ["gpt-5-mini", "gpt-5-codex", "other"], req), {
    ok: false,
    required: "0.20.1",
    models: ["gpt-5-mini", "gpt-5-codex"],
  });
  assert.deepEqual(checkCli("codex", "0.15.0", ["gpt-5-mini", "gpt-5-codex"], req), {
    ok: false,
    required: "0.20.1",
    models: ["gpt-5-codex"],
  });
  assert.deepEqual(checkCli("codex", "0.20.1-beta", ["gpt-5-codex"], req), { ok: true });
  assert.deepEqual(checkCli("codex", "garbage", ["gpt-5-codex"], req), { ok: true });
  assert.deepEqual(checkCli("agy", "0.0.1", ["x"], req), { ok: true });
});

test("updateCommand", () => {
  assert.equal(updateCommand("codex", req), "upd");
  assert.equal(updateCommand("agy", req), null);
  assert.equal(updateCommand("nope", req), null);
});

test("битый файл отвергается", (t) => {
  assert.throws(() => parseCliRequirements({ codex: { rules: [{ model_id: "x", min_version: "new" }] } }));
  assert.throws(() => parseCliRequirements({ codex: {} }));
  assert.throws(() => parseCliRequirements([]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-req-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{not json");
  assert.throws(() => loadCliRequirements(bad));
});

test("файл из репозитория валиден", () => {
  const real = loadCliRequirements();
  for (const e of ["claude", "codex", "qwen", "agy"]) assert.ok(real[e]);
});
