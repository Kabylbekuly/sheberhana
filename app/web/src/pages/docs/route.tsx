import { FileTextIcon } from "lucide-react";
import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { DocPage } from "./DocPage.tsx";
import { DocsPage } from "./list/DocsPage.tsx";
import { docsUrl } from "./list/labels.ts";

// Рабочие документы проекта (SPR-54-EPIC-WORK_DOC): список и просмотр/редактор документа.
export const routes: PageRoute[] = [
  {
    path: "p/:pid/docs",
    element: <DocsPage />,
    title: t("Документы"),
    nav: {
      group: "main",
      label: t("Документы"),
      icon: FileTextIcon,
      order: 48,
    },
  },
  {
    path: "p/:pid/docs/:doc",
    element: <DocPage />,
    title: (c) => c.names.object ?? t("Документ"),
    crumbs: (c) => [{ label: t("Документы"), to: docsUrl(c.pid!) }],
  },
];
