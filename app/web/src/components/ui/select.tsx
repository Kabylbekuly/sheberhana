import * as React from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Command as CommandPrimitive } from "cmdk";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { t } from "@/i18n";

/** Пункт выпадающего списка. Пустое значение (`""`) допустимо — «все», «нет», «авто». */
export interface SelectOption<V extends string = string> {
  value: V;
  label: React.ReactNode;
  /** Текст для поиска, когда `label` — не строка. */
  keywords?: string;
  /** Серая подпись справа (цена, движок…). */
  hint?: React.ReactNode;
  disabled?: boolean;
  /** Заголовок группы: подряд идущие пункты с одним `group` идут под одним заголовком. */
  group?: string;
}

export interface SelectProps<V extends string = string> {
  value: V;
  onValueChange?: (value: V) => void;
  options: readonly SelectOption<V>[];
  /** Подпись, когда выбранного значения нет среди пунктов. */
  placeholder?: React.ReactNode;
  size?: "sm" | "default";
  /** Поле поиска в списке; по умолчанию — когда пунктов больше 8. */
  searchable?: boolean;
  disabled?: boolean;
  required?: boolean;
  /** Имя скрытого поля формы (значение уходит в `FormData`). */
  name?: string;
  id?: string;
  className?: string;
  contentClassName?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false";
}

/** Порог, после которого в списке появляется поиск. */
export const SEARCH_FROM = 9;

function textOf(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** Ключ пункта для cmdk: уникален и не зависит от регистра. */
const keyOf = (i: number) => `o${i}`;

const filterBy =
  (words: Map<string, string>) =>
  (value: string, search: string): number =>
    (words.get(value) ?? "").includes(search.trim().toLowerCase()) ? 1 : 0;

const TRIGGER =
  "inline-flex w-fit min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border border-input bg-card px-2.5 text-left text-ui whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none hover:border-muted-foreground/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[size=default]:h-8 data-[size=sm]:h-7 data-[placeholder]:text-muted-foreground dark:bg-muted dark:aria-invalid:ring-destructive/40";

/**
 * Единый выпадающий список сайта: кнопка-поле и всплывающий список (Radix Popover + cmdk).
 * Стрелки, Enter, Esc; при длинном списке — поиск. Вместо `<select>` / `NativeSelect` на страницах.
 */
function Select<V extends string = string>({
  value,
  onValueChange,
  options,
  placeholder,
  size = "default",
  searchable,
  disabled,
  required,
  name,
  id,
  className,
  contentClassName,
  ...aria
}: SelectProps<V>) {
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState("");
  const listId = React.useId();
  const rootRef = React.useRef<HTMLDivElement>(null);
  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const search = searchable ?? options.length >= SEARCH_FROM;
  const words = React.useMemo(
    () => new Map(options.map((o, i) => [keyOf(i), `${textOf(o.label)} ${o.keywords ?? ""}`.toLowerCase()])),
    [options],
  );

  const toggle = (next: boolean) => {
    if (next) setActive(keyOf(Math.max(0, selectedIndex)));
    setOpen(next);
  };
  const pick = (o: SelectOption<V>) => {
    setOpen(false);
    if (o.value !== value) onValueChange?.(o.value);
  };

  // пункты подряд с одним `group` — под одним заголовком
  const blocks: { group?: string; items: { o: SelectOption<V>; i: number }[] }[] = [];
  options.forEach((o, i) => {
    const last = blocks[blocks.length - 1];
    if (last && last.group === o.group) last.items.push({ o, i });
    else blocks.push({ group: o.group, items: [{ o, i }] });
  });

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={toggle}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-haspopup="listbox"
          aria-required={required || undefined}
          {...aria}
          disabled={disabled}
          value={value}
          data-slot="select-trigger"
          data-size={size}
          data-placeholder={selected ? undefined : ""}
          className={cn(TRIGGER, className)}
          onKeyDown={(e) => {
            if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              toggle(true);
            }
          }}
        >
          <span data-slot="select-value" className="min-w-0 flex-1 truncate">
            {selected ? selected.label : (placeholder ?? t("Выберите…"))}
          </span>
          <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground opacity-60" />
        </button>
      </PopoverPrimitive.Trigger>
      {name !== undefined ? <input type="hidden" name={name} value={value} /> : null}
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          id={listId}
          data-slot="select-content"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            const root = rootRef.current;
            (root?.querySelector<HTMLInputElement>("[cmdk-input]") ?? root)?.focus();
          }}
          className={cn(
            "z-50 max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) min-w-[10rem] max-w-[min(28rem,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
            contentClassName,
          )}
        >
          <CommandPrimitive
            ref={rootRef}
            label={t("Поиск в списке")}
            tabIndex={-1}
            loop
            value={active}
            onValueChange={setActive}
            filter={filterBy(words)}
            className="flex flex-col outline-none"
          >
            {search ? (
              <div className="flex h-9 items-center gap-2 border-b px-2.5">
                <SearchIcon aria-hidden="true" className="size-4 shrink-0 opacity-50" />
                <CommandPrimitive.Input
                  placeholder={t("Поиск…")}
                  className="h-full w-full border-0 bg-transparent text-ui outline-hidden placeholder:text-muted-foreground"
                />
              </div>
            ) : null}
            <CommandPrimitive.List
              label={aria["aria-label"] ?? t("Варианты")}
              className="max-h-72 scroll-py-1 overflow-x-hidden overflow-y-auto p-1"
            >
              <CommandPrimitive.Empty className="py-4 text-center text-ui text-muted-foreground">
                {t("Ничего не найдено")}
              </CommandPrimitive.Empty>
              {blocks.map((b, bi) => (
                <CommandPrimitive.Group
                  key={bi}
                  heading={b.group}
                  className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {b.items.map(({ o, i }) => (
                    <CommandPrimitive.Item
                      key={keyOf(i)}
                      value={keyOf(i)}
                      disabled={o.disabled}
                      onSelect={() => pick(o)}
                      data-slot="select-item"
                      data-option-value={o.value}
                      className="relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-ui outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                    >
                      <span className="min-w-0 flex-1 truncate">{o.label}</span>
                      {o.hint ? <span className="shrink-0 text-xs text-muted-foreground">{o.hint}</span> : null}
                      {o.value === value ? (
                        <CheckIcon aria-hidden="true" className="absolute right-2 size-4 text-foreground" />
                      ) : null}
                    </CommandPrimitive.Item>
                  ))}
                </CommandPrimitive.Group>
              ))}
            </CommandPrimitive.List>
          </CommandPrimitive>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export { Select };
