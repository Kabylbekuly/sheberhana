import { useState } from "react";
import type { FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { InlineError, Page, PageHeader, TextAreaField, isMac, useHotkey } from "@/components/app";
import { t } from "@/i18n";
import { createQuickTask, listAgents, listModels, listRoles, qk } from "../../api.ts";
import { agentChip } from "../roles/RolesPage.tsx";
import { plansUrl } from "../plans/labels.tsx";

const EXAMPLE = () => t("Например: на странице входа добавить кнопку «Забыли пароль?» и письмо со ссылкой для сброса.");
const MAX = 5000;

/** «Техлид · Fable» — роль и модель агента-техлида; null, если такого агента нет. */
function useTechleadLabel(): string | null {
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const roles = useQuery({ queryKey: qk.roles(), queryFn: listRoles });
  const models = useQuery({ queryKey: qk.models(), queryFn: listModels });
  const role = roles.data?.find((r) => r.key === "techlead");
  const agent = role ? agents.data?.find((a) => a.role_id === role.id) : undefined;
  return role && agent ? agentChip(agent, role, models.data ?? []) : null;
}

/** Быстрая задача: одно поле, дальше техлид переписывает текст в задачу с подзадачами. */
export function QuickTaskPage() {
  const pid = Number(useParams().pid);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [parallel, setParallel] = useState(1);
  const techlead = useTechleadLabel();

  const send = useMutation({
    mutationFn: () => createQuickTask(pid, { text: text.trim(), parallel }),
    onSuccess: (plan) => {
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void qc.invalidateQueries({ queryKey: qk.ideas() });
      void navigate(`${plansUrl(pid)}/${plan.id}`);
    },
  });
  const valid = text.trim().length > 0 && text.length <= MAX;
  const submit = () => {
    if (valid && !send.isPending) send.mutate();
  };

  useHotkey("mod+enter", submit, { label: t("Отправить форму") });

  const board = `/p/${pid}`;
  return (
    <Page
      header={
        <PageHeader
          actions={<Kbd>{isMac() ? "⌘↵" : "Ctrl+↵"}</Kbd>}
        />
      }
    >
      <form
        className="mx-auto flex w-full max-w-2xl flex-col gap-3 text-ui"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          submit();
        }}
      >
        <TextAreaField
          label={t("Что нужно сделать?")}
          rows={8}
          autoFocus
          value={text}
          maxLength={MAX}
          placeholder={EXAMPLE()}
          onChange={(e) => setText(e.target.value)}
          disabled={send.isPending}
        />
        <fieldset disabled={send.isPending} className="flex flex-wrap gap-3" aria-describedby="parallel-hint">
          <legend className="mb-2 text-sm font-medium">{t("Исполнителей")}</legend>
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} className="flex items-center gap-1.5">
              <input type="radio" name="parallel" value={n} checked={parallel === n} onChange={() => setParallel(n)} />
              {n}
            </label>
          ))}
        </fieldset>
        <p id="parallel-hint" className="m-0 text-xs text-muted-foreground">{t("Больше — быстрее, но дороже на проверки и склейку.")}</p>
        <InlineError error={send.error} title={t("Не удалось отправить")} />
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={!valid || send.isPending} aria-busy={send.isPending || undefined}>
            {t("Отправить техлиду")}
          </Button>
          <Link to={`${board}/tasks/new`} className="text-sm underline-offset-4 hover:underline">
            {t("Подробная форма")}
          </Link>
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          {techlead ? `${t("Перепишет: {who}.", { who: techlead })} ` : ""}
          {t("Вы увидите, во что превратилась задача, и одобрите её или отклоните.")}
        </p>
      </form>
    </Page>
  );
}
