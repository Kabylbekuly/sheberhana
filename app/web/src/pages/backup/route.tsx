import type { PageRoute } from "../../layout/page-route.ts";
import { BackupPage } from "./BackupPage.tsx";

export const route: PageRoute = { path: "backup", element: <BackupPage />, shell: "settings" };
