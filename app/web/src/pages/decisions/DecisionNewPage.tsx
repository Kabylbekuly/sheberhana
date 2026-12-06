import { useNavigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { decisionLabel } from "@sheberhana/shared";
import type { Decision } from "@sheberhana/shared";

import { ErrorState, LoadingState, Page, PageHeader, errorText, notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { createDecision, getDecision, qk, supersedeDecision } from "../../api.ts";
import { DecisionForm, EMPTY_DECISION, toCreate } from "./DecisionForm.tsx";
import type { DecisionValues } from "./DecisionForm.tsx";
import { decisionUrl } from "./labels.tsx";

/** Форма «Записать решение»; с `?replace=N` — «Заменить новым»: контекст и область взяты у старого решения. */
export function DecisionNewPage() {
  const pid = Number(useParams().pid);
  const [search] = useSearchParams();
  const raw = search.get("replace");
  const replace = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const old = useQuery({
    queryKey: qk.decision(pid, replace ?? 0),
    queryFn: () => getDecision(pid, replace as number),
    enabled: replace !== null,
  });

  const save = useMutation({
    mutationFn: async (v: DecisionValues): Promise<Decision> => {
      const created = await createDecision(pid, toCreate(v));
      if (replace === null) return created;
      try {
        await supersedeDecision(pid, replace, created.num);
      } catch (e) {
        await qc.invalidateQueries({ queryKey: qk.decisions(pid) });
        notifyError(
          t("{created} записано, но {old} не заменено", {
            created: decisionLabel(created),
            old: decisionLabel({ num: replace }),
          }),
          errorText(e) ?? undefined,
        );
        return created;
      }
      return created;
    },
    onSuccess: async (created) => {
      await qc.invalidateQueries({ queryKey: qk.decisions(pid) });
      notifyOk(
        replace === null
          ? t("{label} записано как предложение", { label: decisionLabel(created) })
          : t("{created} заменило {old}", { created: decisionLabel(created), old: decisionLabel({ num: replace }) }),
      );
      navigate(decisionUrl(pid, created.num));
    },
    onError: (e) => notifyError(t("Не удалось записать решение"), errorText(e) ?? undefined),
  });

  if (replace !== null && old.isError) {
    return <Page header={<PageHeader />}><ErrorState error={old.error} onRetry={() => void old.refetch()} /></Page>;
  }
  if (replace !== null && !old.data) return <Page header={<PageHeader />}><LoadingState /></Page>;
  const o = old.data;
  const initial: DecisionValues = o
    ? {
        ...EMPTY_DECISION,
        context: `${t("Заменяет {label} «{title}».", { label: decisionLabel(o), title: o.title })}\n\n${o.context}`.trim(),
        scope: o.scope,
      }
    : EMPTY_DECISION;

  return (
    <Page header={<PageHeader />}>
      <DecisionForm
        initial={initial}
        label={o ? t("Заменить решение новым") : t("Новое решение")}
        submitLabel={o ? t("Заменить") : t("Записать", "decision")}
        pending={save.isPending}
        onSubmit={(v) => save.mutate(v)}
        onCancel={() => navigate(-1)}
      />
    </Page>
  );
}
