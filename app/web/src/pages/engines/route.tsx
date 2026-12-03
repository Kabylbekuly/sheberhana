import type { PageRoute } from "../../layout/page-route.ts";
import { EnginesPage } from "./EnginesPage.tsx";

export const route: PageRoute = { path: "engines", element: <EnginesPage />, shell: "settings" };
