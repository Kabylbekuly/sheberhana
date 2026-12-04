import { useMemo } from "react";
import { ChevronDownIcon, MessageSquareQuoteIcon, PlusIcon, XIcon } from "lucide-react";
import {
  CHAT_ROLES_MAX,
  ROLE_MODEL_ENGINE,
  chatModelLabel,
  roleShortTitle,
  type ChatRole,
  type Model,
  type Role,
} from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";

/** Значение пункта «как в настройках» в выборе модели роли (модель из таблицы «роль → модель»). */
const DEFAULT_MODEL = "";

export interface ChatRolesProps {
  /** Роли, добавленные в чат. */
  roles: readonly ChatRole[];
  /** Справочник ролей для «+ Роль» (`listRoles`). */
  catalog?: readonly Role[];
  catalogLoading?: boolean;
  catalogError?: unknown;
  /** Каталог моделей; в выбор модели роли попадают только модели Claude. */
  models?: readonly Model[];
  /** Ключи ролей, чей ход сейчас идёт («пишет…»). */
  writing?: readonly string[];
  /** Первичная загрузка ролей чата. */
  loading?: boolean;
  /** Ошибка загрузки ролей чата. */
  error?: unknown;
  onRetry?: () => void;
  /** Можно ли менять роли (владелец и чат не в архиве); нет — только чипы. */
  editable?: boolean;
  /** Идёт добавление, смена модели или удаление роли. */
  busy?: boolean;
  /** Идёт запуск «Критики ролей». */
  starting?: boolean;
  onAdd?: (roleKey: string) => void;
  /** Новая модель роли в этом чате; `null` — как в настройках. */
  onModelChange?: (roleKey: string, model: string | null) => void;
  onRemove?: (roleKey: string) => void;
  onCritique?: () => void;
  className?: string;
}

/** Подпись чипа: «Архитектор · Opus». */
export function chatRoleLabel(role: Pick<ChatRole, "title" | "short_title" | "model">): string {
  const name = role.short_title.trim() || roleShortTitle(role.title);
  return `${name} · ${chatModelLabel(role.model)}`;
}

/** Подпись модели в выборе: короткое имя из каталога (Opus, Sonnet…) или по id. */
const modelName = (m: Pick<Model, "name" | "model_id">) => m.name?.trim() || chatModelLabel(m.model_id);

/**
 * Роли чата строкой чипов в шапке: «Архитектор · Opus» с выбором модели (только Claude, «как в настройках» → `null`)
 * и «Убрать из чата»; «+ Роль» — меню справочника без уже добавленных (не больше CHAT_ROLES_MAX);
 * «Критика ролей» зовёт все роли сразу. У роли, чей ход идёт, — «пишет…».
 */
export function ChatRoles({
  roles,
  catalog = [],
  catalogLoading = false,
  catalogError,
  models = [],
  writing = [],
  loading = false,
  error,
  onRetry,
  editable = false,
  busy = false,
  starting = false,
  onAdd,
  onModelChange,
  onRemove,
  onCritique,
  className,
}: ChatRolesProps) {
  const added = useMemo(() => new Set(roles.map((r) => r.role_key)), [roles]);
  const free = useMemo(() => catalog.filter((r) => !added.has(r.key)), [catalog, added]);
  const claude = useMemo(() => models.filter((m) => m.engine === ROLE_MODEL_ENGINE), [models]);
  const writingSet = useMemo(() => new Set(writing), [writing]);

  const full = roles.length >= CHAT_ROLES_MAX;
  const critiqueRunning = writing.length > 0;
  const canCritique = editable && !!onCritique && roles.length > 0 && !critiqueRunning && !starting;
  const critiqueHint =
    roles.length === 0
      ? t("Добавьте роль, чтобы позвать критику")
      : critiqueRunning
        ? t("Роли уже отвечают")
        : t("Все роли чата ответят на разговор");

  if (!editable && roles.length === 0 && !loading && !error) return null;

  return (
    <div
      data-slot="chat-roles"
      aria-label={t("Роли чата")}
      role="group"
      className={cn("flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2 text-xs", className)}
    >
      <span className="mr-0.5 text-muted-foreground">{t("Роли:")}</span>

      {loading && roles.length === 0 ? (
        <span data-part="roles-loading" className="flex items-center gap-1 text-muted-foreground">
          <Spinner aria-hidden="true" role="presentation" className="size-3" />
          {t("загрузка…")}
        </span>
      ) : null}

      {error ? (
        <span data-part="roles-error" role="alert" className="flex items-center gap-1 text-destructive">
          {t("Роли не загрузились")}
          {onRetry ? (
            <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={onRetry}>
              {t("Повторить")}
            </Button>
          ) : null}
        </span>
      ) : null}

      {roles.map((r) => {
        const label = chatRoleLabel(r);
        const isWriting = writingSet.has(r.role_key);
        const mark = isWriting ? (
          <span data-part="writing" className="flex items-center gap-1 font-normal text-primary">
            <Spinner aria-hidden="true" role="presentation" className="size-3" />
            {t("пишет…")}
          </span>
        ) : null;

        if (!editable) {
          return (
            <span
              key={r.role_key}
              data-part="role-chip"
              data-role={r.role_key}
              className="flex items-center gap-1.5 rounded-full border border-border bg-card/70 px-2 py-0.5"
            >
              <span data-part="role-label">{label}</span>
              {mark}
            </span>
          );
        }

        // модель роли может быть не из списка (каталог изменился) — она остаётся видна выбранной
        const options = claude.some((m) => m.model_id === r.model) || r.source !== "chat"
          ? claude
          : [...claude, { model_id: r.model, name: r.model_name } as Pick<Model, "model_id" | "name">];
        const value = r.source === "chat" ? r.model : DEFAULT_MODEL;
        return (
          <DropdownMenu key={r.role_key}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-part="role-chip"
                data-role={r.role_key}
                aria-label={isWriting ? t("Роль {label}, пишет", { label }) : t("Роль {label}", { label })}
                disabled={busy}
                className="h-6 gap-1.5 rounded-full px-2 text-xs"
              >
                <span data-part="role-label">{label}</span>
                {mark}
                <ChevronDownIcon aria-hidden="true" className="size-3 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-52">
              <DropdownMenuLabel>{t("Модель роли «{name}»", { name: roleShortTitle(r.title) })}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={value}
                onValueChange={(next) => {
                  if (next === value) return;
                  onModelChange?.(r.role_key, next === DEFAULT_MODEL ? null : next);
                }}
              >
                <DropdownMenuRadioItem value={DEFAULT_MODEL}>{t("Как в настройках")}</DropdownMenuRadioItem>
                {options.map((m) => (
                  <DropdownMenuRadioItem key={m.model_id} value={m.model_id}>
                    {modelName(m)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {claude.length === 0 ? (
                <DropdownMenuItem disabled>{t("Моделей Claude в каталоге нет")}</DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onRemove?.(r.role_key)}>
                <XIcon aria-hidden="true" />
                {t("Убрать из чата")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        );
      })}

      {editable ? (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={full || busy || !onAdd}
                title={full ? t("Не больше {n} ролей", { n: CHAT_ROLES_MAX }) : t("Добавить роль в чат")}
                className="h-6 px-2 text-xs"
              >
                <PlusIcon aria-hidden="true" className="size-3.5" />
                {t("Роль")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {catalogLoading ? (
                <DropdownMenuItem disabled>{t("Загрузка ролей…")}</DropdownMenuItem>
              ) : catalogError ? (
                <DropdownMenuItem disabled>{t("Справочник ролей не загрузился")}</DropdownMenuItem>
              ) : free.length === 0 ? (
                <DropdownMenuItem disabled>
                  {catalog.length === 0 ? t("В справочнике нет ролей") : t("Все роли уже в чате")}
                </DropdownMenuItem>
              ) : (
                free.map((r) => (
                  <DropdownMenuItem key={r.key} onSelect={() => onAdd?.(r.key)}>
                    {r.title}
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {full ? (
            <span data-part="roles-full" className="text-muted-foreground">
              {t("не больше {n} ролей", { n: CHAT_ROLES_MAX })}
            </span>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canCritique}
            aria-busy={starting || undefined}
            title={critiqueHint}
            onClick={() => onCritique?.()}
            className="ml-auto h-6 px-2 text-xs"
          >
            {starting ? (
              <Spinner aria-hidden="true" role="presentation" className="size-3" />
            ) : (
              <MessageSquareQuoteIcon aria-hidden="true" className="size-3.5" />
            )}
            {t("Критика ролей")}
          </Button>
        </>
      ) : null}
    </div>
  );
}
