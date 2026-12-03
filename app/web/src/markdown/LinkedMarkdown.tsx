import { useMemo, type MouseEvent } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";

import { getKbTree, listAgents, listTasks, qk } from "../api.ts";
import { Markdown, type FileResolver } from "./Markdown.tsx";
import { makeResolver, type LinkTargets } from "./links.ts";

export interface LinkedMarkdownProps {
  pid: number;
  text: string;
  /** Живые страницы; не передали — берутся из дерева проекта. */
  pages?: LinkTargets["pages"];
  /** Вложения задачи: `attachment:<имя>` → адрес файла. */
  files?: FileResolver;
  /** Выбор варианта в разделе «Варианты». */
  onChooseVariant?: (index: number) => void;
}

/** Markdown с рабочими `[[ссылками]]` проекта; клик по внутренней ссылке — переход без перезагрузки. */
export function LinkedMarkdown({ pid, text, pages, files, onChooseVariant }: LinkedMarkdownProps) {
  const navigate = useNavigate();
  const tree = useQuery({ queryKey: qk.kbTree(pid), queryFn: () => getKbTree(pid), enabled: pages === undefined });
  const tasks = useQuery({ queryKey: qk.tasks(pid), queryFn: () => listTasks(pid) });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: () => listAgents() });
  const known = pages ?? tree.data?.pages;
  const links = useMemo(
    () => makeResolver({ pid, pages: known ?? [], tasks: tasks.data, agents: agents.data }),
    [pid, known, tasks.data, agents.data],
  );

  function onClick(e: MouseEvent<HTMLDivElement>) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element).closest?.("a");
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || !href.startsWith("/") || href.startsWith("//")) return;
    if (a.getAttribute("target") && a.getAttribute("target") !== "_self") return;
    e.preventDefault();
    void navigate(href);
  }

  return (
    <div data-slot="kb-markdown" className="min-w-0" onClick={onClick}>
      <Markdown text={text} links={links} {...(files ? { files } : {})} {...(onChooseVariant ? { onChooseVariant } : {})} />
    </div>
  );
}
