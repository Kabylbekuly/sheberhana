import type { PageRoute } from "../../layout/page-route.ts";
import { IdeaChatRedirect } from "../legacy-redirects.tsx";

// Старая страница идеи ведёт в перенесённый чат (SPR-65); страница удалена.
// Списки чатов проекта — на доску (старые адреса — в `pages/routes-legacy.tsx`).
export const route: PageRoute = { path: "p/:pid/chats/:id", element: <IdeaChatRedirect /> };
