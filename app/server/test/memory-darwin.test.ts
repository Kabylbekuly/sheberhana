import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePs, parseTopFootprints, readDarwinFootprints, readPs, shortName } from "../src/memory/darwin.ts";

const OPTS = { timeoutMs: 1000, maxBuffer: 1000 };

test("parseTopFootprints: единицы, суффиксы +/-, дробь и мусор", () => {
  const m = parseTopFootprints(
    ["Processes: 1", "PID    MEM", "101    45M", "102    1G+", "103    512K-", "104    0B", "105    1.5M", "bad line", "106 12X", ""].join("\n"),
  );
  assert.equal(m.get(101), 45 * 1024 ** 2);
  assert.equal(m.get(102), 1024 ** 3);
  assert.equal(m.get(103), 512 * 1024);
  assert.equal(m.get(104), 0);
  assert.equal(m.get(105), Math.round(1.5 * 1024 ** 2));
  assert.equal(m.has(106), false);
  assert.equal(m.size, 5);
});

test("parsePs: поля, RSS в байтах, имя без пути и аргументов", () => {
  const rows = parsePs(
    [
      "  10     1    10 Thu Dec 10 18:13:00 2026   2048 /usr/bin/secret-tool",
      " 200    10    10 Thu Dec  3 09:01:02 2026    100 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "broken",
    ].join("\n"),
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { pid: 10, ppid: 1, pgid: 10, start: "Thu Dec 10 18:13:00 2026", rssBytes: 2048 * 1024, name: "secret-tool" });
  assert.equal(rows[1]!.name, "Google Chrome");
  assert.equal(rows[1]!.start, "Thu Dec 3 09:01:02 2026");
});

test("shortName: пустое и управляющие символы", () => {
  assert.equal(shortName("/"), "process");
  assert.equal(shortName("/a/b\u0007c"), "bc");
  assert.equal(shortName("x".repeat(500)).length, 120);
});

test("readPs / readDarwinFootprints: команды без shell и пустой вывод — ошибка", async () => {
  const calls: Array<[string, string[]]> = [];
  const exec = async (f: string, a: string[]) => {
    calls.push([f, a]);
    return f === "ps" ? "1 0 1 Thu Dec 10 18:13:00 2026 10 launchd\n" : "1 5M\n";
  };
  assert.equal((await readPs(exec, OPTS)).length, 1);
  assert.equal((await readDarwinFootprints(exec, OPTS)).get(1), 5 * 1024 ** 2);
  assert.deepEqual(calls[1], ["top", ["-l", "1", "-stats", "pid,mem"]]);
  assert.equal(calls[0]![0], "ps");
  await assert.rejects(readPs(async () => "", OPTS), /ps/);
  await assert.rejects(readDarwinFootprints(async () => "nothing", OPTS), /top/);
});
