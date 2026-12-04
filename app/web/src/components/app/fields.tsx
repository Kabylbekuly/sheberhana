import { useId, type ComponentProps, type ReactNode } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
}

interface Ids {
  id: string;
  hintId: string;
  errorId: string;
}

function useFieldIds(id?: string): Ids {
  const auto = useId();
  const base = id ?? auto;
  return { id: base, hintId: `${base}-hint`, errorId: `${base}-error` };
}

function describedBy(ids: Ids, hint: ReactNode, error: ReactNode, own?: string): string | undefined {
  const parts = [own, hint ? ids.hintId : "", error ? ids.errorId : ""].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

function Notes({ ids, hint, error }: { ids: Ids; hint: ReactNode; error: ReactNode }) {
  return (
    <>
      {hint ? <FieldDescription id={ids.hintId}>{hint}</FieldDescription> : null}
      {error ? (
        <p id={ids.errorId} data-slot="field-error" className="m-0 text-xs font-normal text-destructive">
          {error}
        </p>
      ) : null}
    </>
  );
}

function Label({ ids, label, required }: { ids: Ids; label: ReactNode; required?: boolean }) {
  return (
    <FieldLabel htmlFor={ids.id} className="gap-1">
      {label}
      {required ? (
        <>
          <span
            className="text-[color-mix(in_srgb,var(--color-destructive)_70%,var(--color-foreground))]"
            aria-hidden="true"
          >
            *
          </span>
          <span className="sr-only">{t("обязательное поле")}</span>
        </>
      ) : null}
    </FieldLabel>
  );
}

function Box({ error, disabled, horizontal, children }: { error: ReactNode; disabled?: boolean; horizontal?: boolean; children: ReactNode }) {
  return (
    <Field
      orientation={horizontal ? "horizontal" : "vertical"}
      data-invalid={error ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      className="gap-1.5"
    >
      {children}
    </Field>
  );
}

export type TextFieldProps = FieldProps & Omit<ComponentProps<"input">, "required">;

export function TextField({ label, hint, error, required, id, type = "text", ...rest }: TextFieldProps) {
  const ids = useFieldIds(id);
  return (
    <Box error={error} disabled={rest.disabled}>
      <Label ids={ids} label={label} required={required} />
      <Input
        {...rest}
        type={type}
        id={ids.id}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(ids, hint, error, rest["aria-describedby"])}
      />
      <Notes ids={ids} hint={hint} error={error} />
    </Box>
  );
}

export type TextAreaFieldProps = FieldProps & Omit<ComponentProps<"textarea">, "required"> & { mono?: boolean };

export function TextAreaField({ label, hint, error, required, id, className, rows = 4, mono, ...rest }: TextAreaFieldProps) {
  const ids = useFieldIds(id);
  return (
    <Box error={error} disabled={rest.disabled}>
      <Label ids={ids} label={label} required={required} />
      <Textarea
        {...rest}
        rows={rows}
        id={ids.id}
        className={cn("[field-sizing:fixed] resize-y", mono && "font-mono text-xs", className)}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(ids, hint, error, rest["aria-describedby"])}
      />
      <Notes ids={ids} hint={hint} error={error} />
    </Box>
  );
}

export interface SelectOption {
  value: string;
  label: ReactNode;
}

export type SelectFieldProps = FieldProps &
  Omit<ComponentProps<"select">, "required" | "children" | "size"> & { options: SelectOption[]; size?: "sm" | "default" };

export function SelectField({ label, hint, error, required, id, options, ...rest }: SelectFieldProps) {
  const ids = useFieldIds(id);
  return (
    <Box error={error} disabled={rest.disabled}>
      <Label ids={ids} label={label} required={required} />
      <NativeSelect
        {...rest}
        id={ids.id}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(ids, hint, error, rest["aria-describedby"])}
      >
        {options.map((o) => (
          <NativeSelectOption key={o.value} value={o.value}>
            {o.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Notes ids={ids} hint={hint} error={error} />
    </Box>
  );
}

export interface ToggleFieldProps extends FieldProps {
  id?: string;
  name?: string;
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

/** Флажок (Radix `checkbox`, роль `checkbox`): подпись справа, подсказка и ошибка под ней. */
export function CheckboxField({ label, hint, error, required, id, onCheckedChange, className, ...rest }: ToggleFieldProps) {
  const ids = useFieldIds(id);
  return (
    <Box error={error} disabled={rest.disabled} horizontal>
      <Checkbox
        {...rest}
        id={ids.id}
        className={cn("self-start mt-px", className)}
        required={required}
        onCheckedChange={(v) => onCheckedChange?.(v === true)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(ids, hint, error)}
      />
      <FieldContent>
        <Label ids={ids} label={label} required={required} />
        <Notes ids={ids} hint={hint} error={error} />
      </FieldContent>
    </Box>
  );
}

/** Переключатель (Radix `switch`, роль `switch`): подпись и подсказка слева, переключатель справа. */
export function SwitchField({ label, hint, error, required, id, onCheckedChange, ...rest }: ToggleFieldProps) {
  const ids = useFieldIds(id);
  return (
    <Box error={error} disabled={rest.disabled} horizontal>
      <FieldContent>
        <Label ids={ids} label={label} required={required} />
        <Notes ids={ids} hint={hint} error={error} />
      </FieldContent>
      <Switch
        {...rest}
        id={ids.id}
        required={required}
        onCheckedChange={(v) => onCheckedChange?.(v)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(ids, hint, error)}
      />
    </Box>
  );
}
