import { useId, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";

export interface DisclosureProps {
  title: ReactNode;
  summary?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}

/** Mount on first opening; keep child state when collapsed again. */
export function Disclosure({ title, summary, defaultOpen = false, children, className, contentClassName }: DisclosureProps) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [mounted, setMounted] = useState(defaultOpen);
  return (
    <div className={className}>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className="inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => { setMounted(true); setOpen(!open); }}
        >
          <ChevronDownIcon aria-hidden="true" className={`size-4 transition-transform ${open ? "" : "-rotate-90"}`} />
          {title}
        </button>
        {summary != null && <span className="text-sm text-muted-foreground">{summary}</span>}
      </div>
      <div id={id} hidden={!open} className={open ? contentClassName : "hidden"}>
        {mounted ? children : null}
      </div>
    </div>
  );
}
