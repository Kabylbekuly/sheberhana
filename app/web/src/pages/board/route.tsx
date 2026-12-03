import type { PageRoute } from "../../layout/page-route.ts";
import { BoardPage } from "./BoardPage.tsx";

// пункт меню «Доска» — в `pages/all-board/route.tsx`: без проекта он ведёт на доску всех проектов
export const route: PageRoute = { path: "p/:pid", element: <BoardPage /> };
