import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProcessConsumer, ProcessMemorySnapshot } from "@sheberhana/shared";
import { formatWaitBytes, memoryWaitDetail } from "../src/memory/wait-reason.ts";

const MB = 2 ** 20;
const NOW = Date.parse("2026-12-10T12:00:10Z");
const AT = "2026-12-10T12:00:00Z";

function row(p: Partial<ProcessConsumer> & Pick<ProcessConsumer, "kind" | "key" | "name">): ProcessConsumer {
  return { pid: null, bytes: 0, metric: "rss", sampled_at: AT, partial: false, ...p };
}
function snap(consumers: ProcessConsumer[], state: ProcessMemorySnapshot["state"] = "fresh", sampled: string | null = AT): ProcessMemorySnapshot {
  return { state, sampled_at: sampled, metric: "mixed", partial: false, totals: { runners: null, checks: null, external: null }, consumers };
}

test("форматирование байт", () => {
  assert.equal(formatWaitBytes(512 * MB), "512 МБ");
  assert.equal(formatWaitBytes(1.5 * 1024 * MB), "1.5 ГБ");
});

test("до трёх своих групп и трёх внешних, по убыванию; проверки входят в группу", () => {
  const rows = [
    row({ kind: "runner", key: "a", name: "alpha", project_id: 1, runner: "auto-1", bytes: 100 * MB }),
    row({ kind: "check", key: "a2", name: "alpha", project_id: 1, runner: "auto-1", bytes: 900 * MB }),
    row({ kind: "runner", key: "b", name: "beta", project_id: 2, runner: "auto-2", bytes: 300 * MB }),
    row({ kind: "runner", key: "c", name: "gamma", project_id: 3, runner: "auto-3", bytes: 200 * MB }),
    row({ kind: "runner", key: "d", name: "delta", project_id: 4, runner: "auto-4", bytes: 50 * MB }),
    row({ kind: "external", key: "e1", name: "Chrome", pid: 11, bytes: 2048 * MB }),
    row({ kind: "external", key: "e2", name: "Xcode", pid: 12, bytes: 700 * MB }),
    row({ kind: "external", key: "e3", name: "Slack", pid: 13, bytes: 600 * MB }),
    row({ kind: "external", key: "e4", name: "Mail", pid: 14, bytes: 10 * MB }),
  ];
  assert.equal(
    memoryWaitDetail(snap(rows), NOW),
    "крупнейшие по памяти — свои: alpha/auto-1 1000 МБ RSS, beta/auto-2 300 МБ RSS, gamma/auto-3 200 МБ RSS; " +
      "чужие: Chrome PID 11 2.0 ГБ RSS, Xcode PID 12 700 МБ RSS, Slack PID 13 600 МБ RSS",
  );
});

test("совпадающие имена проектов различаются номером; null не ноль; partial с ≥", () => {
  const rows = [
    row({ kind: "runner", key: "a", name: "app", project_id: 1, runner: "auto-1", bytes: 300 * MB, metric: "footprint" }),
    row({ kind: "runner", key: "b", name: "app", project_id: 2, runner: "auto-1", bytes: 200 * MB, partial: true }),
    row({ kind: "runner", key: "c", name: "nodata", project_id: 3, runner: "auto-9", bytes: null }),
  ];
  assert.equal(
    memoryWaitDetail(snap(rows), NOW),
    "крупнейшие по памяти — свои: app/auto-1 (проект 1) 300 МБ footprint, app/auto-1 (проект 2) ≥200 МБ RSS",
  );
});

test("только одна категория; пустой свежий снимок — пусто", () => {
  assert.equal(memoryWaitDetail(snap([]), NOW), "");
  const ext = snap([row({ kind: "external", key: "e", name: "Chrome", pid: 5, bytes: 100 * MB })]);
  assert.equal(memoryWaitDetail(ext, NOW), "крупнейшие по памяти — чужие: Chrome PID 5 100 МБ RSS");
});

test("CPU: рейтинг подписан «по памяти», не причина CPU", () => {
  const s = snap([row({ kind: "external", key: "e", name: "Chrome", pid: 5, bytes: 100 * MB })]);
  assert.equal(memoryWaitDetail(s, NOW, "cpu"), "по памяти (не причина загрузки CPU) — чужие: Chrome PID 5 100 МБ RSS");
});

test("stale, unavailable, unsupported — короткая пометка без рейтинга", () => {
  const rows = [row({ kind: "external", key: "e", name: "Chrome", pid: 5, bytes: 100 * MB })];
  const old = memoryWaitDetail(snap(rows), NOW + 60_000);
  assert.equal(old, "данные о потребителях памяти устарели");
  assert.equal(memoryWaitDetail(snap(rows, "stale"), NOW), "данные о потребителях памяти устарели");
  assert.equal(memoryWaitDetail(snap(rows, "unavailable", null), NOW), "данных о потребителях памяти пока нет");
  assert.equal(memoryWaitDetail(snap(rows, "unsupported"), NOW), "потребители памяти на этой системе не измеряются");
  assert.ok(!old.includes("Chrome"));
});
