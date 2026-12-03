import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Idea } from "@sheberhana/shared";
import { orchestraUrl } from "../../orchestra/labels.tsx";
import { planUrl } from "../../plans/labels.tsx";
import { ideaBadge } from "../labels.ts";
import { ideaPageUrl } from "./idea-page-rules.ts";

const LINK = "underline underline-offset-4";

/**
 * Полоса цепочки на странице чата: «Передан в оркестр №N · статус → План №M → задачи k/n влиты» и ссылка
 * на страницу идеи. Чат никуда не передан и плана нет — полосы нет.
 */
export function IdeaChain({ idea }: { idea: Idea }) {
  const { orchestra, plan } = idea.links;
  if (orchestra === null && plan === null) return null;
  const pid = idea.project_id;
  const parts: ReactNode[] = [];
  if (orchestra !== null) {
    parts.push(
      <Link key="orchestra" to={orchestraUrl(pid, orchestra)} className={LINK} data-part="chain-orchestra">
        {ideaBadge(idea).text}
      </Link>,
    );
  }
  if (plan !== null) {
    parts.push(
      <Link key="plan" to={planUrl(pid, plan)} className={LINK} data-part="chain-plan">
        План №{plan}
      </Link>,
    );
  }
  if (idea.tasks_total > 0) {
    parts.push(
      <span key="tasks" className="tabular-nums" data-part="chain-tasks">
        задачи {idea.tasks_merged}/{idea.tasks_total} влиты
      </span>,
    );
  }
  return (
    <nav
      aria-label="Что породил чат"
      data-part="idea-chain"
      className={
        "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border p-2 text-sm " +
        (idea.stage === "failed" || idea.waiting?.kind === "failed" ? "border-destructive/50 bg-destructive/5" : "border-border")
      }
    >
      {parts.map((p, n) => (
        <span key={n} className="flex items-center gap-2">
          {n > 0 ? (
            <span aria-hidden="true" className="text-muted-foreground">
              →
            </span>
          ) : null}
          {p}
        </span>
      ))}
      <Link to={ideaPageUrl(idea.key)} className={`ml-auto text-muted-foreground ${LINK}`} data-part="chain-idea">
        Вся цепочка
      </Link>
    </nav>
  );
}
