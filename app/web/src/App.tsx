import { useState } from "react";
import { RouterProvider, createBrowserRouter } from "react-router";
import { routes } from "./routes.tsx";

export function App() {
  const [router] = useState(() => createBrowserRouter(routes));
  return <RouterProvider router={router} />;
}
