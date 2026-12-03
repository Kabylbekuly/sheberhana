import http from "node:http";
import type { AddressInfo } from "node:net";

// Заглушка MCP-сервера для проб SPR-59: повторяет форму mcp/http.ts (POST /mcp, JSON-RPC без сессий, ответы
// application/json; initialize, tools/list, tools/call), но с одним инструментом `probe_ping`, а вызовы пишет в список.

export interface StubCall {
  method: string;
  authorization: string | undefined;
  params: unknown;
}

export interface McpStub {
  port: number;
  url: string;
  /** Все JSON-RPC запросы, пришедшие на /mcp, по порядку. */
  calls: StubCall[];
  close(): Promise<void>;
}

export const PROBE_TOOL = "probe_ping";

/** Заглушка на 127.0.0.1:0. readOnlyHint — ставить ли `annotations: { readOnlyHint: true }` у инструмента. */
export async function startMcpStub(opts: { readOnlyHint?: boolean } = {}): Promise<McpStub> {
  const calls: StubCall[] = [];
  const tool = {
    name: PROBE_TOOL,
    description: "Проба связи: возвращает pong. Вызови один раз, когда просят проверить связь.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    ...(opts.readOnlyHint ? { annotations: { readOnlyHint: true } } : {}),
  };
  const result = (id: unknown, r: unknown) => ({ jsonrpc: "2.0", id, result: r });
  const handle = (msg: { id?: unknown; method?: string; params?: { protocolVersion?: string } }) => {
    switch (msg.method) {
      case "initialize":
        return result(msg.id, {
          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "sheberhana", version: "probe" },
        });
      case "ping":
        return result(msg.id, {});
      case "tools/list":
        return result(msg.id, { tools: [tool] });
      case "tools/call":
        return result(msg.id, { content: [{ type: "text", text: "pong" }] });
      default:
        return { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (s: string) => (raw += s));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/mcp") {
        res.writeHead(405, { allow: "POST" }).end();
        return;
      }
      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const msgs = Array.isArray(body) ? body : [body];
      const out: unknown[] = [];
      for (const m of msgs) {
        calls.push({ method: String(m.method), authorization: req.headers.authorization, params: m.params });
        if (m.id !== undefined) out.push(handle(m));
      }
      if (out.length === 0) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(body) ? out : out[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
