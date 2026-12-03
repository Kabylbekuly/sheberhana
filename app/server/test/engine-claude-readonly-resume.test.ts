import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { claudeArgs, scrubMcpKeys } from "../src/engines/claude.ts";
import type { EngineJob, EngineSession } from "../src/engines/types.ts";

// Ход чата на чтение (readOnly): продолжает сессию --resume коротким сообщением и читает папку хода и базу знаний
// через --add-dir, но без записи, без доски и без Bash кроме чтения истории git.

const ok = () => Promise.resolve({ ok: true, message: "" });
const session: EngineSession = { note: ok, hold: ok, done: ok, approve: ok, reject: ok };

function job(extra: Partial<EngineJob> = {}): EngineJob {
  return {
    role: "lead",
    readOnly: true,
    agent: "главный",
    taskId: null,
    taskFile: null,
    cwd: "/tmp/repo",
    prompt: "ПОЛНОЕ ЗАДАНИЕ",
    maxTurns: 30,
    mainBranch: "main",
    allowedCommands: [],
    session,
    signal: new AbortController().signal,
    ...extra,
  };
}

const after = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

test("readOnly + продолжение: -p короткое сообщение и --resume <id>", () => {
  const a = claudeArgs(job({ resumeSessionId: "sess-1", resumePrompt: "НОВОЕ" }));
  assert.equal(a[a.indexOf("-p") + 1], "НОВОЕ");
  assert.deepEqual(after(a, "--resume"), ["sess-1"]);
  assert.ok(!a.includes("ПОЛНОЕ ЗАДАНИЕ"));
  assert.equal(a[a.indexOf("--permission-mode") + 1], "plan");
});

test("readOnly без resumePrompt или без id сессии — полное задание без --resume", () => {
  for (const extra of [{}, { resumeSessionId: "sess-1" }, { resumePrompt: "НОВОЕ" }]) {
    const a = claudeArgs(job(extra));
    assert.equal(a[a.indexOf("-p") + 1], "ПОЛНОЕ ЗАДАНИЕ");
    assert.ok(!a.includes("--resume"), JSON.stringify(extra));
  }
});

test("readOnly: папка хода и база знаний — --add-dir; kb внутри папки хода не дублируется; запись и доска запрещены", () => {
  const out = path.join("/tmp", "chats", "chat-1");
  const inner = claudeArgs(job({ outDir: out, kbDir: path.join(out, "kb") }));
  assert.deepEqual(after(inner, "--add-dir"), [out]);
  // соседняя папка с тем же префиксом — не «внутри»
  const sibling = claudeArgs(job({ outDir: out, kbDir: `${out}-kb` }));
  assert.deepEqual(after(sibling, "--add-dir"), [out, `${out}-kb`]);
  const kbOnly = claudeArgs(job({ kbDir: "/tmp/kb" }));
  assert.deepEqual(after(kbOnly, "--add-dir"), ["/tmp/kb"]);
  const none = claudeArgs(job());
  assert.deepEqual(after(none, "--add-dir"), []);

  for (const a of [inner, sibling, kbOnly]) {
    const allowed = a.slice(a.indexOf("--allowedTools") + 1, a.indexOf("--disallowedTools"));
    assert.deepEqual(allowed, ["Read", "Glob", "Grep", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git log:*)"]);
    assert.deepEqual(a.slice(a.indexOf("--disallowedTools") + 1), ["Edit", "Write", "NotebookEdit"]);
    assert.ok(!a.some((x) => x.includes("sheber") || x.startsWith("Edit(") || x.startsWith("Write(")));
  }
});

/** Значения после флага до следующего флага «--…». */
const list = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  if (i < 0) return [];
  const rest = args.slice(i + 1);
  const end = rest.findIndex((x) => x.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
};

test("noShell (ход чата): ни Bash в --tools, ни Bash(...) в --allowedTools, Bash запрещён; линза без noShell видит git diff", () => {
  for (const extra of [{}, { resumeSessionId: "sess-1", resumePrompt: "НОВОЕ" }, { outDir: "/tmp/chats/chat-1", kbDir: "/tmp/kb" }]) {
    const a = claudeArgs(job({ noShell: true, ...extra }));
    assert.deepEqual(list(a, "--tools"), ["Read", "Glob", "Grep"], JSON.stringify(extra));
    assert.deepEqual(list(a, "--allowedTools"), ["Read", "Glob", "Grep"]);
    assert.deepEqual(list(a, "--disallowedTools"), ["Edit", "Write", "NotebookEdit", "Bash"]);
    assert.ok(!a.some((x) => /^Bash\(/.test(x)), "ни одного правила Bash(...)");
    assert.equal(a[a.indexOf("--permission-mode") + 1], "plan");
  }
  // линза (readOnly без noShell): git diff/show/log на месте
  const lens = claudeArgs(job({ role: "reviewer" }));
  assert.deepEqual(list(lens, "--tools"), ["Read", "Glob", "Grep", "Bash"]);
  assert.ok(list(lens, "--allowedTools").includes("Bash(git diff:*)"));
  assert.ok(list(lens, "--allowedTools").includes("Bash(git show:*)"));
  assert.ok(list(lens, "--allowedTools").includes("Bash(git log:*)"));
});

test("mcpConfig (руки хода чата, вариант B): --mcp-config рядом с --strict-mcp-config, режим default, писать нечем", () => {
  // конфигурация — JSON-текстом (ключ не лежит файлом в папке хода): аргумент передаётся как есть, одним элементом
  const cfg = JSON.stringify({ mcpServers: { sheberhana: { type: "http", url: "http://127.0.0.1:4310/mcp", headers: { Authorization: "Bearer qjk_ab" } } } });
  for (const extra of [
    { noShell: true },
    { noShell: true, resumeSessionId: "sess-1", resumePrompt: "НОВОЕ" },
    // и без noShell Bash ходу с руками не возвращается
    {},
    { role: "reviewer" as const },
  ]) {
    const a = claudeArgs(job({ mcpConfig: cfg, ...extra }));
    const tag = JSON.stringify(extra);
    assert.equal(a[a.indexOf("--strict-mcp-config") + 1], "--mcp-config", tag);
    assert.deepEqual(after(a, "--mcp-config"), [cfg], tag);
    assert.deepEqual(list(a, "--mcp-config"), [cfg], "за путём сразу следующий флаг");
    assert.equal(a[a.indexOf("--permission-mode") + 1], "default", tag);
    assert.deepEqual(list(a, "--tools"), ["Read", "Glob", "Grep"], tag);
    assert.deepEqual(list(a, "--allowedTools"), ["Read", "Glob", "Grep", "mcp__sheberhana"], tag);
    assert.deepEqual(list(a, "--disallowedTools"), ["Edit", "Write", "NotebookEdit", "Bash"], tag);
    for (const w of ["Edit", "Write", "NotebookEdit", "Bash"]) {
      assert.ok(!list(a, "--tools").includes(w) && !list(a, "--allowedTools").includes(w), `${w} недоступен: ${tag}`);
    }
    assert.ok(!a.some((x) => /^(Bash|Edit|Write)\(/.test(x)), tag);
  }
  // без mcpConfig (и с пустой строкой) — ни --mcp-config, ни mcp__, режим plan
  for (const extra of [{ noShell: true }, { noShell: true, mcpConfig: "" }, {}]) {
    const a = claudeArgs(job(extra));
    assert.ok(!a.includes("--mcp-config"), JSON.stringify(extra));
    assert.ok(!a.some((x) => x.startsWith("mcp__")), JSON.stringify(extra));
    assert.equal(a[a.indexOf("--permission-mode") + 1], "plan");
  }
  // вне readOnly и в textOnly поле не действует
  for (const extra of [{ readOnly: false, role: "worker" as const }, { textOnly: true }]) {
    const a = claudeArgs(job({ mcpConfig: cfg, ...extra }));
    assert.ok(!a.includes("--mcp-config"), JSON.stringify(extra));
    assert.ok(!a.includes(cfg));
  }
});

test("scrubMcpKeys: ключ MCP хода в тексте заменён, остальное как есть", () => {
  const key = `qjk_${"0123456789abcdef".repeat(4)}`;
  assert.equal(scrubMcpKeys(`ошибка: Bearer ${key} в {"a":1}`), `ошибка: Bearer qjk_*** в {"a":1}`);
  assert.equal(scrubMcpKeys(`${key} и ${key}`), "qjk_*** и qjk_***");
  assert.equal(scrubMcpKeys("без ключа"), "без ключа");
});

test("--resume только с id сессии подходящего формата; иначе — как без сессии, полное задание", () => {
  for (const id of ["sess-1", "0b6f2c1e-9a3d-4c5e-8f00-123456789abc", "_a_b-C9", "a".repeat(201)]) {
    const ro = claudeArgs(job({ resumeSessionId: id, resumePrompt: "НОВОЕ" }));
    assert.deepEqual(after(ro, "--resume"), [id], id);
    const w = claudeArgs(job({ readOnly: false, role: "worker", resumeSessionId: id, resumePrompt: "НОВОЕ" }));
    assert.deepEqual(after(w, "--resume"), [id], `worker ${id}`);
  }
  const bad = ["", "-p", "--dangerously-skip-permissions", "sess 1", "sess/../x", "a;b", "x\ny", "sess-1\n", "сессия"];
  for (const id of bad) {
    for (const extra of [{}, { readOnly: false, role: "worker" as const }, { readOnly: false, role: "lead" as const }]) {
      const a = claudeArgs(job({ ...extra, resumeSessionId: id, resumePrompt: "НОВОЕ" }));
      assert.ok(!a.includes("--resume"), JSON.stringify({ id, extra }));
      assert.equal(a[a.indexOf("-p") + 1], "ПОЛНОЕ ЗАДАНИЕ", JSON.stringify({ id, extra }));
    }
  }
});
