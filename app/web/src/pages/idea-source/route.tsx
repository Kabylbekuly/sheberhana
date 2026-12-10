import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { IdeaSourcePage } from "./IdeaSourcePage.tsx";

// Чтение исходной идеи перенесённого чата (SPR-85). Только GET, пункта меню нет.
export const route: PageRoute = {
  path: "p/:pid/idea-source/:id",
  element: <IdeaSourcePage />,
  title: () => t("Исходная идея"),
};
