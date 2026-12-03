import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";

/** Блок страницы «Проект»: заголовок, ссылка справа и содержимое. */
export function Block({
  id,
  title,
  aside,
  children,
  className,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-labelledby={`po-${id}`} data-block={id} className={className ?? "flex min-w-0 flex-col gap-2"}>
      <div className="flex items-center gap-2">
        <h3 id={`po-${id}`} className="m-0 text-sm font-semibold">
          {title}
        </h3>
        {aside ? <div className="ml-auto text-xs">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Loading() {
  return <Skeleton aria-hidden="true" className="h-12 w-full" />;
}
