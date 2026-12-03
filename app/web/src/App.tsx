import { useState } from "react";
import { RouterProvider, createBrowserRouter } from "react-router";
import { routes } from "./routes.tsx";

/** Сайт под подпапкой (живое демо на GitHub Pages — `--base /sheberhana/demo/`): адреса маршрутов — от неё. */
const basename = import.meta.env.BASE_URL.replace(/\/+$/, "") || "/";

export function App() {
  const [router] = useState(() => createBrowserRouter(routes, { basename }));
  return <RouterProvider router={router} />;
}
