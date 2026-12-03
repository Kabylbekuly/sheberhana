import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.tsx";
import { connectEvents } from "./events.ts";
import { applyTheme, loadTheme } from "./layout/theme.ts";
import { registerServiceWorker } from "./pwa/push.ts";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");

applyTheme(loadTheme());
void registerServiceWorker();

const queryClient = new QueryClient();
connectEvents(queryClient);

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
