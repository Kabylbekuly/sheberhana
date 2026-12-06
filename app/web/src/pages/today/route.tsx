import type { PageRoute } from "../../layout/page-route.ts";
import { ToWaiting } from "../legacy-redirects.tsx";

// «Сегодня» ушло из меню (SPR-65): адрес ведёт в «Ждёт меня». Страница удалена.
export const routes: PageRoute[] = [
  { path: "today", element: <ToWaiting /> },
  { path: "today/:date", element: <ToWaiting /> },
];
