import { useMemo } from "react";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";
import { Markdown } from "../../../../markdown/Markdown.tsx";
import { QuorumBadge } from "../QuorumBadge.tsx";
import { SOP_SECTION_LABEL, quorumOf, type SopSection } from "../quorum.ts";
import { PHASE_LABEL } from "../team/team-rules.ts";

function DraftBlock({
  section,
  empty,
  items,
}: {
  section: SopSection;
  empty: string;
  items: readonly string[];
}) {
  const headId = `orchestra-sop-${section}`;
  const title = SOP_SECTION_LABEL[section];
  return (
    <section data-part={`sop-${section}`} aria-labelledby={headId} className="flex flex-col gap-1">
      <h4 id={headId} className="m-0 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {title}
        <span data-part="count" className="tabular-nums" aria-label={t("всего {total}", { total: items.length })}>
          {items.length}
        </span>
      </h4>
      {items.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {items.map((item, i) => (
            <li key={`${i}-${item.slice(0, 24)}`} className="text-sm [overflow-wrap:anywhere]">
              <Markdown text={item} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Живой SOP-черновик (ТЗ, контракт, задачи) и статус кворума ролей (`ACK` / `OBJECTION` / `Ожидает`),
 * которые обновляются по ходу раундов ещё до сборки финального итога.
 */
export function SopDraftPanel({ detail }: { detail: OrchestraDetail }) {
  const draft = detail.build.sop_draft;
  const quorum = useMemo(() => quorumOf(detail), [detail]);

  return (
    <div data-part="sop-panel" className="flex flex-col gap-3">
      <section data-part="quorum" aria-labelledby="orchestra-quorum-title" className="flex flex-col gap-1.5">
        <h3 id="orchestra-quorum-title" className="m-0 flex flex-wrap items-center gap-1.5 text-xs font-semibold">
          <span>{t("Кворум")}</span>
          <span className="font-normal text-muted-foreground">· {PHASE_LABEL[quorum.phase]}</span>
          {quorum.activeRoles.length > 0 ? (
            <span
              data-part="quorum-count"
              className="ml-auto tabular-nums text-muted-foreground"
              aria-label={t("согласны {ack} из {total}", { ack: quorum.ackCount, total: quorum.activeRoles.length })}
            >
              {quorum.ackCount}/{quorum.activeRoles.length}
            </span>
          ) : null}
        </h3>
        {quorum.activeRoles.length === 0 ? (
          <p className="m-0 text-xs text-muted-foreground">{t("Ролей для кворума пока нет.")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {quorum.activeRoles.map((r) => {
              const st = quorum.byRole[r.key] ?? { status: "pending" as const };
              return (
                <li
                  key={r.key}
                  data-role={r.key}
                  data-quorum={st.status}
                  className="flex flex-col gap-0.5 rounded-md border border-border bg-card px-2.5 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium [overflow-wrap:anywhere]">{r.title}</span>
                    <QuorumBadge quorum={st} showPending className="h-4 px-1.5 py-0 text-[11px]" />
                  </div>
                  {st.status === "OBJECTION" ? (
                    <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {SOP_SECTION_LABEL[st.section]}: {st.text}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section data-part="sop-draft" aria-labelledby="orchestra-sop-draft-title" className="flex flex-col gap-1.5">
        <h3 id="orchestra-sop-draft-title" className="m-0 flex items-center gap-2 text-xs font-semibold">
          <span>{t("SOP-черновик")}</span>
          {draft ? (
            <Badge variant="secondary" data-part="sop-revision" className="h-4 px-1.5 py-0 text-[11px] tabular-nums">
              v{draft.revision}
            </Badge>
          ) : null}
        </h3>
        {!draft ? (
          <p data-part="sop-empty" className="m-0 text-xs text-muted-foreground">
            {t("Черновик контракта появится после начала обсуждения.")}
          </p>
        ) : (
          <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-3">
            <DraftBlock section="spec" empty={t("ТЗ пока пустое.")} items={draft.spec} />
            <DraftBlock section="contract" empty={t("Контракт пока пустой.")} items={draft.contract} />
            <DraftBlock section="tasks" empty={t("Задач пока нет.")} items={draft.tasks} />
          </div>
        )}
      </section>
    </div>
  );
}
