import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { LoginPage } from "./LoginPage.tsx";

// Вход по ссылке из Telegram; общая рамка сайта рисует эту страницу без меню и шапки (layout/Layout.tsx).
export const route: PageRoute = { path: "login/:code", element: <LoginPage />, title: t("Вход") };
