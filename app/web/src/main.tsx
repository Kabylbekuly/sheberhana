import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.tsx";
import { connectEvents } from "./events.ts";
import type { SocketCtor } from "./events.ts";
import { applyTheme, loadTheme } from "./layout/theme.ts";
import { registerServiceWorker } from "./pwa/push.ts";
import "./index.css";

async function boot(): Promise<void> {
  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");

  applyTheme(loadTheme());

  // живое демо (VITE_DEMO=1): ответы API — из снимка, без сервиса; в обычную сборку модуль демо не попадает
  let socket: SocketCtor | undefined;
  if (import.meta.env.VITE_DEMO === "1") {
    const demo = await import("./demo/install.ts");
    socket = demo.installDemo();
  } else {
    void registerServiceWorker();
  }

  const queryClient = new QueryClient();
  connectEvents(queryClient, socket ? { WebSocketImpl: socket } : {});

  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}

void boot();
