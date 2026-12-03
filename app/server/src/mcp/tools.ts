import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadDir } from "../api/autoload.ts";
import type { McpTool } from "./tool-helpers.ts";

export type { ApiCall, McpTool } from "./tool-helpers.ts";

/** Папка инструментов MCP: файл на группу, экспорт `tools: McpTool[]`; новый инструмент = файл здесь. */
export const MCP_TOOLS_DIR = fileURLToPath(new URL("./tools/", import.meta.url));

/** Собирает инструменты из папки (группы — по имени файла); одинаковое имя в двух файлах — ошибка. */
export function loadMcpTools(dir: string = MCP_TOOLS_DIR): McpTool[] {
  const out: McpTool[] = [];
  const from = new Map<string, string>();
  for (const { name: file, mod } of loadDir<{ tools: unknown }>(dir, "tools")) {
    if (!Array.isArray(mod.tools)) throw new Error(`mcp/tools/${file}.ts: экспорт tools должен быть массивом`);
    for (const tool of mod.tools as McpTool[]) {
      const prev = from.get(tool.name);
      if (prev) throw new Error(`Инструмент MCP ${tool.name} объявлен дважды: mcp/tools/${prev}.ts и ${file}.ts`);
      from.set(tool.name, file);
      out.push(tool);
    }
  }
  return out;
}

export const MCP_TOOLS: McpTool[] = loadMcpTools();

/** JSON Schema входа инструмента для tools/list. */
export function inputJsonSchema(tool: McpTool): Record<string, unknown> {
  const s = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  if (s.type !== "object") return { type: "object", properties: {} };
  return s;
}
