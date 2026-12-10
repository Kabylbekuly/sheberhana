import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProcessConsumer, ProcessMemorySnapshot } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { admitCheck, admitNow } from "../src/runner/capacity.ts";
import type { AdmitInput, MachineProbe } from "../src/runner/capacity.ts";

const GB = 2 ** 30;
const MB = 2 ** 20;
const NOW = Date.now();
const AT = new Date().toISOString();
const counts = { pendingAgents: 0, waitingFullChecks: 0 };

const chrome: ProcessConsumer = { kind: "external", key: "e", name: "Chrome", pid: 7, bytes: 900 * MB, metric: "rss", sampled_at: AT, partial: false };
const mine: ProcessConsumer = { kind: "runner", key: "r", name: "app", project_id: 1, runner: "auto-1", pid: 8, bytes: 400 * MB, metric: "rss", sampled_at: AT, partial: false };
const fresh: ProcessMemorySnapshot = { state: "fresh", sampled_at: AT, metric: "rss", partial: false, totals: { runners: null, checks: null, external: null }, consumers: [mine, chrome] };
const none: ProcessMemorySnapshot = { ...fresh, state: "unavailable", sampled_at: null, consumers: [] };

const probe = (over: Partial<{ avail: number; load: number; pressure: "normal" | "warn" }>): MachineProbe => ({
  availableBytes: () => over.avail ?? 8 * GB,
  load1: () => over.load ?? 1,
  cores: () => 12,
  totalBytes: () => 16 * GB,
  pressure: () => over.pressure ?? "normal",
});

test("admitNow: ожидание памяти перечисляет потребителей из снимка", () => {
  const db = openDb(":memory:");
  const text = admitNow(db, probe({ avail: 100 * MB }), counts, fresh);
  assert.match(text ?? "", /^ждёт памяти: свободно 0\.1 ГБ/);
  assert.match(text ?? "", /; крупнейшие по памяти — свои: app\/auto-1 400 МБ RSS; чужие: Chrome PID 7 900 МБ RSS$/);
});

test("admitNow: давление памяти — разгрузка с перечнем", () => {
  const db = openDb(":memory:");
  const text = admitNow(db, probe({ pressure: "warn" }), counts, fresh);
  assert.match(text ?? "", /^ждёт разгрузки машины: давление памяти высокое/);
  assert.match(text ?? "", /крупнейшие по памяти — свои: app\/auto-1/);
});

test("admitNow: CPU-перегрузка подписывает рейтинг «по памяти»", () => {
  const db = openDb(":memory:");
  const text = admitNow(db, probe({ load: 40 }), counts, fresh);
  assert.match(text ?? "", /^ждёт разгрузки машины: нагрузка 40 на 12 ядер/);
  assert.match(text ?? "", /по памяти \(не причина загрузки CPU\) — свои: app\/auto-1/);
});

test("admitNow: устаревший снимок — пометка без рейтинга", () => {
  const db = openDb(":memory:");
  const text = admitNow(db, probe({ avail: 100 * MB }), counts, { ...fresh, state: "stale" });
  assert.match(text ?? "", /; данные о потребителях памяти устарели$/);
  assert.ok(!(text ?? "").includes("Chrome"));
});

test("решение допуска и needBytes не зависят от снимка", () => {
  const db = openDb(":memory:");
  for (const p of [probe({ avail: 100 * MB }), probe({ pressure: "warn" }), probe({ load: 40 }), probe({})]) {
    const a = admitNow(db, p, counts, fresh);
    const b = admitNow(db, p, counts, none);
    assert.equal(a === null, b === null);
    assert.equal((a ?? "").split("; крупнейшие")[0]?.split("; по памяти")[0]?.split("; данных")[0], (b ?? "").split("; данных")[0]);
  }
  const i: AdmitInput = { availableBytes: 100 * MB, load1: 1, cores: 12, minFreeMb: 2048, pendingAgents: 0, waitingFullChecks: 0 };
  const withSnap = admitCheck({ ...i, processMemory: fresh, nowMs: NOW });
  const without = admitCheck(i);
  assert.equal(withSnap.needBytes, without.needBytes);
  assert.equal(withSnap.blocker?.kind, without.blocker?.kind);
});

test("admitCheck: вход без processMemory и пустой свежий снимок не меняют текст", () => {
  const i: AdmitInput = { availableBytes: 100 * MB, load1: 1, cores: 12, minFreeMb: 2048, pendingAgents: 0, waitingFullChecks: 0 };
  const plain = admitCheck(i).blocker?.text;
  assert.equal(admitCheck({ ...i, processMemory: { ...fresh, consumers: [] }, nowMs: NOW }).blocker?.text, plain);
});

test("нет блокера — снимок не нужен", () => {
  assert.equal(admitNow(openDb(":memory:"), probe({}), counts, fresh), null);
});
