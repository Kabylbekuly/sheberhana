import type { ReactNode } from "react";
import { CircleAlertIcon } from "lucide-react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { errorText } from "./errors.ts";

export interface LoadingStateProps {
  text?: string;
  /** Сколько строк-заглушек нарисовать (0 — только текст). */
  rows?: number;
  className?: string;
}

/** Загрузка: строки-заглушки и мелкий текст; `role="status"`. */
export function LoadingState({ text = t("загрузка…"), rows = 3, className }: LoadingStateProps) {
  return (
    <div role="status" aria-live="polite" className={cn("flex flex-col gap-2 py-2", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} aria-hidden="true" className={cn("h-4", i % 3 === 2 ? "w-2/5" : i % 2 ? "w-3/5" : "w-4/5")} />
      ))}
      <span className="text-xs text-muted-foreground">{text}</span>
    </div>
  );
}

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}

/** Пусто: заголовок, пояснение и действие по центру. */
export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  return (
    <Empty className={cn("gap-4 p-6 md:p-8", className)}>
      <EmptyHeader>
        <EmptyTitle className="text-ui font-semibold text-foreground">{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  );
}

export interface ErrorStateProps {
  error: unknown;
  title?: ReactNode;
  onRetry?: () => void;
  className?: string;
}

/** Ошибка загрузки страницы или блока; кнопка «Повторить» при `onRetry`. */
export function ErrorState({ error, title = t("Не удалось загрузить"), onRetry, className }: ErrorStateProps) {
  const text = errorText(error) ?? t("неизвестная ошибка");
  return (
    <div className={cn("flex flex-col items-start gap-3 py-2", className)}>
      <Alert variant="destructive">
        <CircleAlertIcon aria-hidden="true" />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{text}</AlertDescription>
      </Alert>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t("Повторить")}
        </Button>
      ) : null}
    </div>
  );
}

export interface InlineErrorProps {
  error: unknown;
  title?: ReactNode;
  className?: string;
}

/** Компактная ошибка для форм и диалогов; ничего не рисует, если ошибки нет. */
export function InlineError({ error, title, className }: InlineErrorProps) {
  const text = errorText(error);
  if (text === null) return null;
  return (
    <Alert variant="destructive" className={cn("px-3 py-2", className)}>
      <CircleAlertIcon aria-hidden="true" />
      {title ? <AlertTitle>{title}</AlertTitle> : null}
      <AlertDescription>{text}</AlertDescription>
    </Alert>
  );
}
