import { afterEach, expect, test, vi } from "vitest";
import type { McpKey, McpRequest } from "@sheberhana/shared";
import * as api from "./mcp.ts";
import { qk } from "./index.ts";
import { checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const key: McpKey = { id: 1, name: "Claude Desktop", level: "write", mode: "ask", created: "2026-11-30 10:00:00", last_used: null };
const req: McpRequest = {
  id: 5,
  key_id: 1,
  key_name: "Claude Desktop",
  tool: "archive_task",
  args: { id: "SPR-1-WEB-X" },
  project_id: 1,
  status: "approved",
  result: "ok",
  created: "2026-11-30 10:00:00",
  decided: "2026-11-30 10:01:00",
};

checkCases([
  ["listMcpKeys", () => api.listMcpKeys(), "GET", "/api/mcp-keys", undefined, [key]],
  [
    "createMcpKey",
    () => api.createMcpKey({ name: "Claude Desktop", level: "write", mode: "ask" }),
    "POST",
    "/api/mcp-keys",
    { name: "Claude Desktop", level: "write", mode: "ask" },
    { ...key, key: "qjk_secret" },
  ],
  ["updateMcpKey", () => api.updateMcpKey(1, { mode: "auto" }), "PATCH", "/api/mcp-keys/1", { mode: "auto" }, { ...key, mode: "auto" }],
  ["listMcpRequests", () => api.listMcpRequests("pending"), "GET", "/api/mcp-requests?status=pending", undefined, [req]],
  ["approveMcpRequest", () => api.approveMcpRequest(5), "POST", "/api/mcp-requests/5/approve", undefined, req],
  ["rejectMcpRequest", () => api.rejectMcpRequest(5), "POST", "/api/mcp-requests/5/reject", undefined, { ...req, status: "rejected" }],
]);

test("revokeMcpKey — DELETE, ответ { ok: true }", async () => {
  const { calls } = mockApi({ "DELETE /api/mcp-keys/1": { ok: true } });
  await expect(api.revokeMcpKey(1)).resolves.toBeUndefined();
  expect(calls).toEqual([{ method: "DELETE", url: "/api/mcp-keys/1", body: undefined }]);
});

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/mcp-keys": [{ id: "один" }] });
  await expect(api.listMcpKeys()).rejects.toThrow();
});

test("ключ запроса ключей MCP", () => {
  expect(qk.mcpKeys()).toEqual(["mcp-keys"]);
});
