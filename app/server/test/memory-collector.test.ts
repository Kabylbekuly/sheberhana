import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { collectProcessMemory, resetCollector, startCollector } from "../src/memory/collector.ts";
import type { Exec } from "../src/memory/darwin.ts";
import { listRegistrations, readSnapshot, registerProcess, resetMemoryRuntime } from "../src/memory/runtime.ts";

const MB = 1024 ** 2;
const T0 = "Thu Dec 10 18:00:00 2026";
type P = [pid: number, ppid: number, pgid: number, rssKb: number, name: string, start?: string];

function fake(procs: P[], foot: Record<number, string> | null, ps2?: P[]): Exec & { calls: string[] } {
  const fmt = (list: P[]) => list.map(([pid, ppid, pgid, rss, name, st]) => `${pid} ${ppid} ${pgid} ${st ?? T0} ${rss} /bin/${name}`).join("\n");
  let psN = 0;
  const f = (async (file: string) => {
    f.calls.push(file);
    if (file === "ps") return fmt(++psN > 1 && ps2 ? ps2 : procs);
    if (foot === null) throw new Error("top timeout");
    return Object.entries(foot).map(([p, m]) => `${p} ${m}`).join("\n");
  }) as unknown as Exec & { calls: string[] };
  f.calls = [];
  return f;
}
const base = { platform: "darwin", ownPids: [1], now: () => new Date("2026-12-10T13:00:00Z") };
const owner = (kind: "runner" | "check", key: string) => ({ kind, key, name: key });

beforeEach(() => {
  resetMemoryRuntime();
  resetCollector();
});

test("не macOS: unsupported без запуска команд", async () => {
  const exec = fake([], null);
  const s = await collectProcessMemory({ ...base, platform: "linux", exec });
  assert.equal(s.state, "unsupported");
  assert.equal(exec.calls.length, 0);
  assert.equal(s.totals.runners, null);
});

test("дерево, отдельная группа потомка, footprint; рейтинг по bytes; свои PID не внешние", async () => {
  registerProcess(owner("runner", "r1"), 100);
  const exec = fake(
    [
      [1, 0, 1, 10, "service"],
      [100, 1, 100, 1000, "agent"],
      [101, 100, 100, 1000, "child"],
      [102, 101, 102, 1000, "grandchild-own-group"],
      [300, 1, 300, 5000, "chrome"],
    ],
    { 1: "999M", 100: "10M", 101: "20M", 102: "30M", 300: "500M" },
  );
  const s = await collectProcessMemory({ ...base, exec });
  const r = s.consumers.find((c) => c.key === "r1")!;
  assert.equal(r.bytes, 60 * MB);
  assert.equal(r.metric, "footprint");
  assert.equal(r.partial, false);
  assert.equal(s.totals.runners, 60 * MB);
  assert.deepEqual(s.consumers.map((c) => c.name), ["chrome", "r1"]);
  assert.equal(s.consumers.some((c) => c.pid === 1), false);
  assert.equal(s.state, "fresh");
  assert.equal(s.sampled_at, "2026-12-10 13:00:00");
  assert.equal(s.metric, "footprint");
});

test("пересечение: проверка забирает общий PID первой, исполнитель не считает его дважды", async () => {
  registerProcess(owner("runner", "r"), 100);
  registerProcess(owner("check", "c"), 101);
  const exec = fake(
    [[100, 1, 100, 1, "agent"], [101, 100, 101, 1, "check"], [102, 101, 101, 1, "test"]],
    { 100: "10M", 101: "20M", 102: "30M" },
  );
  const s = await collectProcessMemory({ ...base, exec });
  assert.equal(s.consumers.find((c) => c.key === "c")!.bytes, 50 * MB);
  assert.equal(s.consumers.find((c) => c.key === "r")!.bytes, 10 * MB);
  assert.equal(s.totals.checks, 50 * MB);
  assert.equal(s.totals.runners, 10 * MB);
});

test("группа с ведущим корнем включает не-потомков своей группы", async () => {
  registerProcess(owner("runner", "r"), 100);
  const exec = fake([[100, 1, 100, 1, "a"], [150, 1, 100, 1, "orphan-same-group"], [160, 1, 160, 1, "other"]], { 100: "1M", 150: "2M", 160: "4M" });
  const s = await collectProcessMemory({ ...base, exec });
  assert.equal(s.consumers.find((c) => c.key === "r")!.bytes, 3 * MB);
});

test("top недоступен: RSS с меткой и partial у снимка", async () => {
  registerProcess(owner("runner", "r"), 100);
  const exec = fake([[100, 1, 100, 2048, "a"], [101, 100, 100, 1024, "b"]], null);
  const s = await collectProcessMemory({ ...base, exec });
  const r = s.consumers[0]!;
  assert.equal(r.bytes, 3 * MB);
  assert.equal(r.metric, "rss");
  assert.equal(s.metric, "rss");
  assert.equal(s.partial, true);
});

test("часть процессов без footprint: mixed", async () => {
  registerProcess(owner("runner", "r"), 100);
  const exec = fake([[100, 1, 100, 1, "a"], [101, 100, 100, 2048, "b"]], { 100: "5M" });
  const s = await collectProcessMemory({ ...base, exec });
  assert.equal(s.consumers[0]!.bytes, 5 * MB + 2 * MB);
  assert.equal(s.consumers[0]!.metric, "mixed");
  assert.equal(s.metric, "mixed");
});

test("корень исчез: null, а не ноль; totals null", async () => {
  registerProcess(owner("runner", "gone"), 999);
  const s = await collectProcessMemory({ ...base, exec: fake([[100, 1, 100, 1, "a"]], { 100: "1M" }) });
  const r = s.consumers.find((c) => c.key === "gone")!;
  assert.equal(r.bytes, null);
  assert.equal(r.partial, true);
  assert.equal(s.totals.runners, null);
  assert.equal(s.partial, true);
});

test("процесс исчез между замерами: потомок не считается", async () => {
  registerProcess(owner("runner", "r"), 100);
  const first: P[] = [[100, 1, 100, 1, "a"], [101, 100, 100, 1, "b"]];
  const s = await collectProcessMemory({ ...base, exec: fake(first, { 100: "1M", 101: "9M" }, [[100, 1, 100, 1, "a"]]) });
  assert.equal(s.consumers[0]!.bytes, 1 * MB);
});

test("PID reuse между замерами: процесс с другим стартом отбрасывается", async () => {
  registerProcess(owner("runner", "r"), 100);
  const first: P[] = [[100, 1, 100, 1, "a"], [101, 100, 100, 1, "b"]];
  const second: P[] = [[100, 1, 100, 1, "a"], [101, 100, 100, 1, "b", "Thu Dec 10 18:00:09 2026"]];
  const s = await collectProcessMemory({ ...base, exec: fake(first, { 100: "1M", 101: "9M" }, second) });
  assert.equal(s.consumers[0]!.bytes, 1 * MB);
});

test("PID reuse корня между сборами: новый старт при том же поколении — нет данных", async () => {
  registerProcess(owner("runner", "r"), 100);
  const seen = new Map<number, string>();
  const a = await collectProcessMemory({ ...base, seen, exec: fake([[100, 1, 100, 1, "a"]], { 100: "1M" }) });
  assert.equal(a.consumers[0]!.bytes, 1 * MB);
  const b = await collectProcessMemory({ ...base, seen, exec: fake([[100, 1, 100, 1, "other", "Thu Dec 10 19:00:00 2026"]], { 100: "7M" }) });
  const r = b.consumers.find((c) => c.key === "r")!;
  assert.equal(r.bytes, null);
  assert.equal(r.partial, true);
});

test("регистрация заменена во время замера: старое поколение в снимок не попадает", async () => {
  registerProcess(owner("runner", "old"), 100);
  const exec = fake([[100, 1, 100, 1, "a"]], { 100: "1M" });
  let n = 0;
  const regs = () => {
    n++;
    if (n === 2) registerProcess(owner("runner", "new"), 100);
    return listRegistrations();
  };
  const s = await collectProcessMemory({ ...base, exec, registrations: regs });
  assert.equal(s.consumers.some((c) => c.key === "old"), false);
  assert.equal(s.consumers.some((c) => c.key === "new"), false);
});

test("внешние: не более 10 и без аргументов", async () => {
  const procs: P[] = Array.from({ length: 15 }, (_, i) => [200 + i, 1, 200 + i, 1, `ext${i}`] as P);
  const foot = Object.fromEntries(procs.map((p) => [p[0], `${p[0]}M`]));
  const s = await collectProcessMemory({ ...base, exec: fake(procs, foot) });
  assert.equal(s.consumers.length, 10);
  assert.equal(s.consumers[0]!.name, "ext14");
  assert.ok(s.consumers.every((c) => c.kind === "external" && !c.name.includes("/")));
});

test("ps упал: collectProcessMemory бросает", async () => {
  await assert.rejects(collectProcessMemory({ ...base, exec: async () => { throw new Error("boom"); } }));
});

test("startCollector: один сбор за раз, повтор после сбоя, кеш прежнего снимка, остановка", async (t) => {
  let fail = true;
  let running = 0;
  let max = 0;
  let calls = 0;
  const exec: Exec = async (file) => {
    if (file === "ps") {
      calls++;
      running++;
      max = Math.max(max, running);
      await new Promise((r) => setImmediate(r));
      running--;
      if (fail) throw new Error("ps fail");
      return `100 1 100 ${T0} 1 /bin/x\n`;
    }
    return "100 8M\n";
  };
  const published: string[] = [];
  let tick: (() => void) | undefined;
  let cleared = 0;
  const c = startCollector({
    ...base,
    exec,
    publish: (s) => published.push(s.state),
    setInterval: ((fn: () => void) => { tick = fn; return { unref() {} }; }) as never,
    clearInterval: (() => { cleared++; }) as never,
  });
  t.after(() => c.stop());
  assert.equal(startCollector({ ...base }), c, "один сборщик на сервис");
  await Promise.all([c.runNow(), c.runNow(), c.runNow()]);
  assert.equal(calls, 1, "параллельные вызовы делят один сбор");
  assert.equal(max, 1);
  assert.deepEqual(published, [], "сбой ничего не публикует");
  fail = false;
  tick!();
  await c.runNow();
  assert.deepEqual(published, ["fresh"], "повтор после сбоя публикует снимок");
  c.stop();
  assert.equal(cleared, 1);
  const before = calls;
  await c.runNow();
  assert.equal(calls, before, "после stop сбор не стартует");
  assert.equal(readSnapshot().state, "unavailable");
});

test("stop во время сбора: результат не публикуется", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const exec: Exec = async (file) => {
    await gate;
    return file === "ps" ? `100 1 100 ${T0} 1 /bin/x\n` : "100 8M\n";
  };
  const published: string[] = [];
  const c = startCollector({ ...base, exec, publish: (s) => published.push(s.state), setInterval: (() => ({})) as never, clearInterval: (() => {}) as never });
  const run = c.runNow();
  c.stop();
  release();
  await run;
  assert.deepEqual(published, []);
});
