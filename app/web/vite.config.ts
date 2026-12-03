import { readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function readToken(): string | undefined {
  const home = process.env.SHEBERHANA_HOME ?? join(homedir(), ".sheberhana");
  try {
    return readFileSync(join(home, "token"), "utf-8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    host: "127.0.0.1",
    port: 4311,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.SHEBERHANA_PORT ?? 4310}`,
        ws: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            const token = readToken();
            if (token) proxyReq.setHeader("Authorization", `Bearer ${token}`);
          });
          // /api/events — WebSocket: тот же заголовок, токен в адрес не попадает
          proxy.on("proxyReqWs", (proxyReq) => {
            const token = readToken();
            if (token) proxyReq.setHeader("Authorization", `Bearer ${token}`);
          });
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    // под нагрузкой (несколько исполнителей сразу) 5 с мало для userEvent.type на длинных формах
    testTimeout: 20000,
    hookTimeout: 20000,
    // не занимать все ядра: половина, но не меньше 2
    maxWorkers: Math.max(2, Math.floor(availableParallelism() / 2)),
    // в CI (машина GitHub, 3 ядра) тесты с ожиданием по времени иногда не успевают — повтор упавшего теста
    retry: process.env.CI ? 2 : 0,
  },
});
