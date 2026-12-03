#!/usr/bin/env node
// Мост stdio → HTTP для MCP-клиентов, которые умеют только запускать команду (Claude Desktop, Cursor…):
// читает JSON-RPC построчно из stdin, шлёт в POST <SHEBERHANA_URL>/mcp с токеном из <SHEBERHANA_HOME>/token, ответ — в stdout.
// Сервис sheberhana должен быть запущен. Только встроенные модули Node: запускается как `node .../stdio.ts`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const home = process.env.SHEBERHANA_HOME ?? path.join(os.homedir(), ".sheberhana");
const base = (process.env.SHEBERHANA_URL ?? `http://127.0.0.1:${process.env.SHEBERHANA_PORT ?? 4310}`).replace(/\/+$/, "");
const url = base.endsWith("/mcp") ? base : base + "/mcp";

function token(): string {
  if (process.env.SHEBERHANA_TOKEN) return process.env.SHEBERHANA_TOKEN;
  return fs.readFileSync(path.join(home, "token"), "utf8").trim();
}

const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

async function forward(line: string): Promise<void> {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const ids = (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.id !== undefined).map((m) => m.id);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token()}`,
      },
      body: line,
    });
    const text = await res.text();
    if (res.status === 202 || text === "") return;
    if (!res.ok && !text.startsWith("{") && !text.startsWith("[")) throw new Error(`HTTP ${res.status}: ${text}`);
    const out = JSON.parse(text);
    if (Array.isArray(out)) out.forEach(write);
    else if (out.jsonrpc) write(out);
    else throw new Error(out.message ?? `HTTP ${res.status}`);
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code === "ENOENT" ? `нет файла токена в ${home}` : String(err);
    for (const id of ids) {
      write({ jsonrpc: "2.0", id, error: { code: -32000, message: `sheberhana недоступна (${url}): ${why}` } });
    }
  }
}

// по порядку: ответы клиент сопоставляет по id, но порядок упрощает отладку
let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  chain = chain.then(() => forward(line));
});
rl.on("close", () => void chain.then(() => process.exit(0)));
