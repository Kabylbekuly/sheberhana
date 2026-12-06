import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Passport } from "@sheberhana/shared";
import { PencilIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TextAreaField, errorText } from "@/components/app";
import { t } from "@/i18n";
import { qk, updateProject } from "../../api.ts";
import { FIELD_LABEL, fieldPatch, fieldText, type EditableField } from "./text.ts";

const HINT: Partial<Record<EditableField, string>> = {
  stack: t("Через запятую или с новой строки"),
  links: t("По одной на строку: «Название https://…»"),
};

/** Поле паспорта: просмотр и правка на месте; сохраняется по кнопке, ошибка — под полем. */
export function PassportField({
  pid,
  passport,
  field,
  editing,
  onEdit,
  onClose,
  children,
}: {
  pid: number;
  passport: Passport;
  field: EditableField;
  editing: boolean;
  onEdit: () => void;
  onClose: () => void;
  /** Значение для просмотра; пустое — «не задано». */
  children: ReactNode;
}) {
  const client = useQueryClient();
  const [text, setText] = useState(() => fieldText(passport, field));
  const [inputError, setInputError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: Parameters<typeof updateProject>[1]) => updateProject(pid, body),
    onSuccess: async (p) => {
      client.setQueryData(qk.project(pid), p);
      await client.invalidateQueries({ queryKey: qk.passport(pid) });
      onClose();
    },
  });
  const label = FIELD_LABEL[field];

  const start = () => {
    setText(fieldText(passport, field));
    setInputError(null);
    save.reset();
    onEdit();
  };
  const submit = () => {
    const body = fieldPatch(field, text);
    if (typeof body === "string") {
      setInputError(body);
      return;
    }
    setInputError(null);
    save.mutate(body);
  };

  if (editing) {
    const error = inputError ?? (save.isError ? t("Не сохранено: {error}", { error: errorText(save.error) ?? t("ошибка") }) : null);
    return (
      <div data-field={field} className="flex flex-col gap-2">
        <TextAreaField
          label={label}
          hint={HINT[field]}
          error={error}
          rows={field === "stack" ? 2 : field === "description" || field === "goal" ? 3 : 5}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={save.isPending}
          autoFocus
        />
        <div className="flex gap-2">
          <Button size="sm" onClick={submit} disabled={save.isPending}>
            {save.isPending ? t("Сохраняю…") : t("Сохранить")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={save.isPending}>
            {t("Отмена")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div data-field={field} className="group flex min-w-0 flex-col gap-1">
      <div className="flex items-center gap-1">
        <span className="text-xs text-muted-foreground">{label}</span>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-1.5 text-xs text-muted-foreground"
          onClick={start}
          aria-label={t("Изменить: {label}", { label })}
        >
          <PencilIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>
      {children}
    </div>
  );
}
