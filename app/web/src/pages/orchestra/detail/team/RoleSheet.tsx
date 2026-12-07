import { Link } from "react-router";
import type { OrchestraRole, OrchestraTeamModel } from "@sheberhana/shared";

import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { t } from "@/i18n";
import { money } from "../../../../format.ts";
import { RoleEditor } from "./RoleEditor.tsx";
import { PHASE_LABEL, RIGHTS_LABEL, kbHref } from "./team-rules.ts";

export interface RoleSheetProps {
  pid: number;
  orchestraId: number;
  role: OrchestraRole | null;
  model: OrchestraTeamModel | null;
  spent: number;
  editable: boolean;
  onClose: () => void;
}

/** Лист роли: инструкция целиком и знания; при разрешённых правках — редактор. */
export function RoleSheet({ pid, orchestraId, role, model, spent, editable, onClose }: RoleSheetProps) {
  return (
    <Sheet open={role !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        {role ? (
          <>
            <SheetHeader>
              <SheetTitle>{role.title}</SheetTitle>
              <SheetDescription>
                {PHASE_LABEL[role.phase]} · {RIGHTS_LABEL[role.rights]} · {model ? `${model.engine} · ${model.id}` : t("модель не назначена")} ·{" "}
                {money(spent)}
              </SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-4 px-4 pb-4">
              {editable ? (
                <RoleEditor key={role.key} orchestraId={orchestraId} role={role} model={model} onSaved={onClose} onRemoved={onClose} />
              ) : (
                <>
                  <section aria-label={t("Инструкция")} className="flex flex-col gap-1">
                    <h3 className="m-0 text-sm font-semibold">{t("Инструкция")}</h3>
                    <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{role.instruction}</p>
                  </section>
                  <section aria-label={t("Знания")} className="flex flex-col gap-1">
                    <h3 className="m-0 text-sm font-semibold">{t("Знания")}</h3>
                    {role.knowledge.length === 0 ? (
                      <p className="m-0 text-sm text-muted-foreground">{t("Знаний нет")}</p>
                    ) : (
                      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                        {role.knowledge.map((k) => {
                          const href = kbHref(pid, k);
                          return (
                            <li key={k} className="[overflow-wrap:anywhere]">
                              {href ? (
                                <Link to={href} className="underline">
                                  {k}
                                </Link>
                              ) : (
                                <code className="font-mono text-xs">{k}</code>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                </>
              )}
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
