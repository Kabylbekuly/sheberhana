import { useState } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SparklesIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { draftKb, qk } from "../../../api.ts";
import { planUrl } from "../../plans/labels.tsx";

/**
 * Черновик базы знаний по идее: lead пишет «Что строим», «Требования», «Решения» и вопросы,
 * результат — предложенные правки на странице плана.
 */
export function KbIdeaForm({ pid, embedded = false }: { pid: number; embedded?: boolean }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [idea, setIdea] = useState("");
  const draft = useMutation({
    mutationFn: () => draftKb(pid, { idea: idea.trim() }),
    onSuccess: (plan) => {
      notifyOk(t("Lead пишет черновик базы знаний — правки появятся на странице плана"));
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void navigate(planUrl(pid, plan.id));
    },
    onError: (e) => notifyError(e, t("Не удалось запустить черновик")),
  });
  const empty = idea.trim() === "";

  return (
    <form
      aria-label={t("Черновик базы знаний по идее")}
      className={
        embedded
          ? "flex w-full max-w-2xl flex-col gap-2"
          : "mx-auto flex w-full max-w-2xl flex-col gap-2 rounded-lg border border-border p-4"
      }
      onSubmit={(e) => {
        e.preventDefault();
        if (!empty && !draft.isPending) draft.mutate();
      }}
    >
      <label htmlFor="kb-idea" className="text-sm font-medium">
        {t("Опишите идею")}
      </label>
      <p className="m-0 text-xs text-muted-foreground">
        {t(
          "ИИ напишет первую версию страниц «Что строим», «Требования», «Решения» и вопросы к вам. Вы примете или отклоните каждую правку на странице плана.",
        )}
      </p>
      <Textarea
        id="kb-idea"
        rows={5}
        value={idea}
        placeholder={t("Что строим, для кого и зачем")}
        onChange={(e) => setIdea(e.target.value)}
      />
      <div>
        <Button type="submit" size="sm" disabled={empty || draft.isPending}>
          <SparklesIcon aria-hidden="true" />
          {t("Написать черновик базы знаний")}
        </Button>
      </div>
    </form>
  );
}
