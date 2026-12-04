import { useMutation } from "@tanstack/react-query";
import { MessageCircleQuestionIcon } from "lucide-react";
import type { ChatLinkTask } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError } from "@/components/app";
import { answerTask } from "../../../api/tasks.ts";
import { CardFrame, TaskLink, useRefreshLinks, type CardScope } from "./shared.tsx";

export interface QuestionCardProps {
  scope: CardScope;
  taskId: string;
  /** Задача из вида карточек; null — задачи в виде нет. */
  task: ChatLinkTask | null;
  /** Последняя ли это карточка вопроса по задаче в ленте: у прежних вопрос уже сменился. */
  latest?: boolean;
}

/**
 * Вопрос исполнителя: текст и варианты кнопками (ответ — номер варианта с 1), свободного поля нет.
 * Задача уже не на паузе, вопрос снят или сменился — «Отвечено», кнопок нет.
 */
export function QuestionCard({ scope, taskId, task, latest = true }: QuestionCardProps) {
  const refresh = useRefreshLinks(scope);
  const answer = useMutation({
    mutationFn: (option: number) => answerTask(scope.pid, taskId, { option }),
    onSuccess: refresh,
  });

  const question = task?.question ?? null;
  const open = !!question && task?.status === "hold" && latest && !answer.isSuccess;
  const chosen = answer.isSuccess ? answer.variables : null;

  return (
    <CardFrame
      kind="question"
      label={
        <>
          {t("Вопрос исполнителя")} ·{" "}
          <TaskLink pid={scope.pid} id={taskId} className="font-mono">
            {taskId}
          </TaskLink>
        </>
      }
      icon={<MessageCircleQuestionIcon aria-hidden="true" className="size-3.5" />}
    >
      {open && question ? (
        <>
          <p data-part="card-question" className="[overflow-wrap:anywhere]">
            {question.question}
          </p>
          <div data-part="card-options" className="flex flex-wrap gap-2">
            {question.options.map((text, i) => (
              <Button
                key={i}
                type="button"
                size="sm"
                variant="outline"
                disabled={answer.isPending}
                aria-busy={(answer.isPending && answer.variables === i + 1) || undefined}
                onClick={() => answer.mutate(i + 1)}
                className="h-auto max-w-full py-1 text-left whitespace-normal"
              >
                {answer.isPending && answer.variables === i + 1 ? (
                  <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
                ) : null}
                {text}
              </Button>
            ))}
          </div>
          {question.options.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("Вариантов нет — ответьте в задаче.")}</p>
          ) : null}
        </>
      ) : (
        <p data-part="card-answered" className="text-xs text-muted-foreground">
          {task || chosen !== null ? t("Отвечено") : t("Вопрос недоступен — откройте задачу.")}
          {chosen !== null && question?.options[chosen - 1] ? `: ${question.options[chosen - 1]}` : ""}
        </p>
      )}
      {answer.error ? <InlineError error={answer.error} title={t("Не удалось ответить")} /> : null}
    </CardFrame>
  );
}
