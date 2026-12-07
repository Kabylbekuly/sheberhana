import { SettingsIcon } from "lucide-react";
import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { McpKeysPage } from "./McpKeysPage.tsx";
import { SettingsRedirect } from "./SettingsLayout.tsx";
import { settingsActive } from "./tabs.ts";

// «Настройки» — одна страница со вкладками; вкладки живут по прежним адресам (`shell: "settings"` у страниц)
export const routes: PageRoute[] = [
  {
    path: "settings",
    element: <SettingsRedirect />,
    nav: { group: "footer", label: t("Настройки"), icon: SettingsIcon, order: 20, active: settingsActive },
  },
  { path: "settings/:tab", element: <SettingsRedirect /> },
  // «Внешние ИИ»: личные ключи MCP — своей папки у вкладки нет, она часть «Настроек»
  { path: "mcp-keys", element: <McpKeysPage />, shell: "settings", title: t("Внешние ИИ") },
];
