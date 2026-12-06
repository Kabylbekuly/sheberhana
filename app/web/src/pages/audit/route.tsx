import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { AuditPage } from "./AuditPage.tsx";

export const route: PageRoute = { path: "audit", element: <AuditPage />, shell: "settings", title: t("Журнал") };
