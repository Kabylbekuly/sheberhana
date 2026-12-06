import { useRef, useState, type RefObject } from "react";
import { Heading1Icon, Heading2Icon, BoldIcon, ItalicIcon, ListIcon, ListOrderedIcon, ListChecksIcon, CodeIcon, LinkIcon } from "lucide-react";
import { isMac } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { t } from "@/i18n";
import { applyFormatTo, type FormatKind } from "./format.ts";

const formats = [
  { kind: "h1", label: t("Заголовок 1"), icon: Heading1Icon },
  { kind: "h2", label: t("Заголовок 2"), icon: Heading2Icon },
  { kind: "bold", label: t("Жирный"), icon: BoldIcon, key: "B" },
  { kind: "italic", label: t("Курсив"), icon: ItalicIcon, key: "I" },
  { kind: "bullet", label: t("Список"), icon: ListIcon },
  { kind: "numbered", label: t("Нумерованный список"), icon: ListOrderedIcon },
  { kind: "checklist", label: t("Чек-лист"), icon: ListChecksIcon },
  { kind: "code", label: t("Код"), icon: CodeIcon },
  { kind: "link", label: t("Ссылка"), icon: LinkIcon },
] satisfies { kind: FormatKind; label: string; icon: typeof BoldIcon; key?: string }[];

export function FormatToolbar({ textareaRef, setText }: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setText: (text: string) => void;
}) {
  const [active, setActive] = useState(0);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const mod = isMac() ? "⌘" : "Ctrl+";

  return (
    <div role="toolbar" aria-label={t("Форматирование")} className="sticky top-0 z-10 flex flex-wrap items-center gap-1 border-b bg-background py-1">
      {formats.map(({ kind, label, icon: Icon, key }, index) => (
        <Tooltip key={kind}>
          <TooltipTrigger asChild>
            <Button
              ref={(el) => { buttons.current[index] = el; }}
              type="button" variant="ghost" size="icon-sm"
              aria-label={label}
              tabIndex={active === index ? 0 : -1}
              onFocus={() => setActive(index)}
              onMouseDown={(e) => e.preventDefault()}
              onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                const next = (index + (e.key === "ArrowRight" ? 1 : -1) + formats.length) % formats.length;
                buttons.current[next]?.focus();
              }}
              onClick={() => {
                if (textareaRef.current) applyFormatTo(textareaRef.current, kind, setText);
              }}
            >
              <Icon aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent className="flex items-center gap-2">
            {label}{key ? <Kbd>{mod}{key}</Kbd> : null}
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}
