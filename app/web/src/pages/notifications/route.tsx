import type { PageRoute } from "../../layout/page-route.ts";
import { NotificationSettingsPage } from "./NotificationSettingsPage.tsx";
import { NotificationsFeedPage } from "./NotificationsFeedPage.tsx";

export const routes: PageRoute[] = [
  { path: "notifications", element: <NotificationSettingsPage />, shell: "settings" },
  // лента уведомлений — не настройка: вне вкладок «Настроек»
  { path: "notifications/all", element: <NotificationsFeedPage /> },
];
