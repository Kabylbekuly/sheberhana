import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ShieldQuestionIcon } from "lucide-react";
import type { ChatConfirm, ChatConfirmRequest, McpRequest, McpRequestStatus } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError } from "@/components/app";
import { approveChatConfirm, rejectChatConfirm } from "../../../api/chats.ts";
import { CardFrame, patchLinks, useRefreshLinks, type CardScope } from "./shared.tsx";

export const CONFIRM_STATUS_LABEL: Record<McpRequestStatus, string> = {
  pending: t("ждёт решения"),
  approved: t("разрешено"),
  rejected: t("отклонено"),
  failed: t("не вышло"),
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : typeof v === "number" ? String(v) : null);

/** Поля настроек проекта, которые модель чата может предложить (CHAT_ONLY_FIELDS на сервисе). */
const PROJECT_FIELD: Record<string, string> = {
  description: "Описание",
  goal: "Текущая цель",
  stack: "Стек",
  rules: "Правила",
  links: "Ссылки",
  conflict_zones: "Зоны конфликтов",
  check: "Проверка",
  check_fast: "Быстрая проверка",
};

function fieldValue(v: unknown): string {
  if (typeof v === "string") return v.trim() === "" ? t("(пусто)") : v;
  if (Array.isArray(v)) {
    if (v.length === 0) return t("(пусто)");
    return v.map((x) => (typeof x === "string" ? x : typeof x === "object" && x !== null && "url" in x ? String((x as { url: unknown }).url) : JSON.stringify(x))).join(", ");
  }
  return JSON.stringify(v);
}

/** Действие модели человеческим языком; неизвестный инструмент — имя и аргументы (без project_id). */
export function describeChatAction(tool: string, args: Readonly<Record<string, unknown>>): string {
  const task = str(args.task_id);
  switch (tool) {
    case "start_task":
      if (task) return t("Запустить задачу {id}", { id: task });
      break;
    case "mark_ready": {
      const ids = Array.isArray(args.task_ids) ? args.task_ids.map(str).filter((x): x is string => x !== null) : [];
      if (ids.length > 0) return t("В очередь: {ids}", { ids: ids.join(", ") });
      break;
    }
    case "answer_task": {
      if (!task) break;
      const option = str(args.option);
      const text = str(args.text);
      const what = [option ? t("вариант {n}", { n: option }) : null, text ? `«${text}»` : null].filter(Boolean).join(", ");
      return `${t("Ответить на вопрос {id}", { id: task })}${what ? `: ${what}` : ""}`;
    }
    case "update_project": {
      const parts = Object.entries(args)
        .filter(([k, v]) => k !== "project_id" && v !== undefined)
        .map(([k, v]) => `${t(PROJECT_FIELD[k] ?? k)}:\n${fieldValue(v)}`);
      if (parts.length > 0) return `${t("Изменить настройки проекта")}\n\n${parts.join("\n\n")}`;
      break;
    }
  }
  const { project_id: _pid, ...rest } = args;
  const shown = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : "";
  return `${tool}${shown}`;
}

/**
 * Подтверждение дорогих действий модели чата: список действий и одна пара кнопок «Разрешить» / «Отклонить»
 * на все ждущие запросы ключа; после решения — итог каждого запроса, кнопок нет.
 */
export function ConfirmCard({ scope, keyId, confirm }: { scope: CardScope; keyId: number; confirm: ChatConfirm | null }) {
  const client = useQueryClient();
  const refresh = useRefreshLinks(scope);
  const decide = useMutation({
    mutationFn: (verdict: "approve" | "reject") =>
      verdict === "approve" ? approveChatConfirm(scope.pid, scope.chatId, keyId) : rejectChatConfirm(scope.pid, scope.chatId, keyId),
    onSuccess: (done: McpRequest[]) => {
      const byId = new Map(done.map((r) => [r.id, r]));
      patchLinks(client, scope, (v) => ({
        ...v,
        confirms: v.confirms.map((c) =>
          c.key_id !== keyId
            ? c
            : {
                ...c,
                requests: c.requests.map((r) => {
                  const d = byId.get(r.id);
                  return d ? { ...r, status: d.status, result: d.result } : r;
                }),
              },
        ),
      }));
      refresh();
      // настройки проекта поменялись — «Настройки», «О проекте» и готовность перечитают проект
      if (done.some((r) => r.tool === "update_project" && r.status === "approved")) {
        void client.invalidateQueries({ queryKey: ["projects"] });
      }
    },
  });

  const requests: ChatConfirmRequest[] = confirm?.requests ?? [];
  const pending = requests.some((r) => r.status === "pending");

  return (
    <CardFrame
      kind="confirm"
      label={pending ? t("Модель просит разрешения") : t("Подтверждение действий")}
      icon={<ShieldQuestionIcon aria-hidden="true" className="size-3.5" />}
    >
      {requests.length === 0 ? (
        <p data-part="card-empty" className="text-xs text-muted-foreground">
          {t("Действий нет.")}
        </p>
      ) : (
        <ul data-part="card-actions" className="m-0 flex list-none flex-col gap-1 p-0">
          {requests.map((r) => (
            <li key={r.id} data-part="card-action" data-status={r.status} className="flex flex-col gap-0.5">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className="whitespace-pre-line [overflow-wrap:anywhere]">{describeChatAction(r.tool, r.args)}</span>
                {r.status !== "pending" ? (
                  <span
                    className={cn(
                      "ml-auto text-xs",
                      r.status === "approved" ? "text-muted-foreground" : "text-destructive",
                    )}
                  >
                    {CONFIRM_STATUS_LABEL[r.status]}
                  </span>
                ) : null}
              </span>
              {r.status !== "pending" && r.result.trim() ? (
                <span data-part="card-result" className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {r.result}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {pending ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={decide.isPending}
            aria-busy={(decide.isPending && decide.variables === "approve") || undefined}
            onClick={() => decide.mutate("approve")}
          >
            {decide.isPending && decide.variables === "approve" ? (
              <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
            ) : null}
            {t("Разрешить")}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate("reject")}>
            {t("Отклонить")}
          </Button>
        </div>
      ) : null}
      {decide.error ? <InlineError error={decide.error} title={t("Не удалось передать решение")} /> : null}
    </CardFrame>
  );
}
