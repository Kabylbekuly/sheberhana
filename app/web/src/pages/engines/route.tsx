import type { PageRoute } from "../../layout/page-route.ts";
import { Navigate } from "react-router";

export const route: PageRoute = { path: "engines", element: <Navigate to="/models" replace /> };
