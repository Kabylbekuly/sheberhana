import { ReceiptIcon } from "lucide-react";
import type { PageRoute } from "../../layout/page-route.ts";
import { UsagePage } from "./UsagePage.tsx";

export const route: PageRoute = {
  path: "usage",
  element: <UsagePage />,
  nav: { group: "footer", label: "Расход", icon: ReceiptIcon, order: 10 },
};
