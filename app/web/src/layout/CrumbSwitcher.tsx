import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import { getKbTree, listAgents, listOrchestras, listPlans, listProjects, listTasks } from "../api.ts";
import { sameSectionIn, type ObjectSwitch } from "./switch.ts";

interface Option {
  key: string;
  label: string;
  /** Текст для поиска: номер, ID и имя. */
  value: string;
  to: string;
  current: boolean;
}

/** Откуда брать пункты: ключ запроса и загрузка. Запрос идёт только пока список открыт. */
interface Source {
  key: readonly unknown[];
  load: () => Promise<Option[]>;
}

/** Содержимое открытого списка: живёт, только пока окно открыто, — тогда и грузит пункты. */
function SwitchList({ source, placeholder, onDone }: { source: Source; placeholder: string; onDone: () => void }) {
  const navigate = useNavigate();
  const list = useQuery({ queryKey: source.key, queryFn: source.load });
  // текущий — сверху, остальные как пришли
  const options = list.data && [...list.data.filter((o) => o.current), ...list.data.filter((o) => !o.current)];
  return (
    <Command>
      <CommandInput placeholder={placeholder} />
      <CommandList>
        <CommandEmpty>{list.isPending ? t("Загружаю…") : list.isError ? t("Не удалось загрузить") : t("Ничего не нашлось")}</CommandEmpty>
        {(options ?? []).map((o) => (
          <CommandItem
            key={o.key}
            value={o.value}
            onSelect={() => {
              onDone();
              if (!o.current) void navigate(o.to);
            }}
          >
            <CheckIcon aria-hidden="true" className={cn("size-4 shrink-0", o.current ? "opacity-100" : "opacity-0")} />
            <span className="min-w-0 truncate">{o.label}</span>
          </CommandItem>
        ))}
      </CommandList>
    </Command>
  );
}

/**
 * Кнопка «⌄» рядом со звеном: выпадающий список с поиском, выбор пункта открывает его страницу.
 * Само звено (ссылка, `<h1>`) остаётся как было.
 */
function Switcher({ label, source, placeholder }: { label: string; source: Source; placeholder: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("Переключить: {label}", { label })}
          data-slot="crumb-switch"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-foreground/70 hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronsUpDownIcon aria-hidden="true" className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <SwitchList source={source} placeholder={placeholder} onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/** Звено проекта: список проектов, выбор открывает тот же раздел в другом проекте. */
export function ProjectSwitcher({ pid, label }: { pid: number; label: string }) {
  const { pathname } = useLocation();
  const source: Source = {
    key: ["switch", "projects", pid, pathname],
    load: async () =>
      (await listProjects()).map((p) => ({
        key: String(p.id),
        label: p.name,
        value: `${p.id} ${p.name}`,
        to: sameSectionIn(pathname, p.id),
        current: p.id === pid,
      })),
  };
  return <Switcher label={label} source={source} placeholder={t("Найти проект…")} />;
}

const PLACEHOLDER: Record<ObjectSwitch["kind"], string> = {
  tasks: t("Найти задачу…"),
  chats: t("Найти чат…"),
  orchestras: t("Найти оркестр…"),
  plans: t("Найти план…"),
  kb: t("Найти страницу…"),
  agents: t("Найти агента…"),
};

async function loadOptions(sw: ObjectSwitch): Promise<Option[]> {
  const pid = sw.pid ?? 0;
  const base = `/p/${pid}`;
  const opt = (id: string | number, label: string, to: string): Option => ({
    key: String(id),
    label,
    value: `${id} ${label}`,
    to,
    current: String(id) === sw.current,
  });
  switch (sw.kind) {
    case "tasks":
      return (await listTasks(pid)).map((task) => opt(task.id, `${task.id} · ${task.title}`, `${base}/tasks/${task.id}`));
    case "chats":
      return (await listOrchestras(pid, "idea")).map((o) =>
        opt(o.id, `${t("Чат №{id}", { id: o.id })} · ${o.goal}`, `${base}/chats/${o.id}`),
      );
    case "orchestras":
      return (await listOrchestras(pid, "build")).map((o) =>
        opt(o.id, `${t("Оркестр №{id}", { id: o.id })} · ${o.goal}`, `${base}/orchestras/${o.id}`),
      );
    case "plans":
      return (await listPlans(pid)).map((p) =>
        opt(p.id, `${t("План №{id}", { id: p.id })} · ${p.title ?? p.goal}`, `${base}/plans/${p.id}`),
      );
    case "kb":
      return (await getKbTree(pid)).pages.map((p) => opt(p.id, p.title, `${base}/kb/${p.id}`));
    case "agents":
      return (await listAgents()).map((a) => opt(a.id, a.name, `/agents/${a.id}`));
  }
}

/** Заголовок страницы объекта: список соседних объектов того же раздела. */
export function ObjectSwitcher({ sw, title }: { sw: ObjectSwitch; title: string }) {
  const source: Source = { key: ["switch", sw.kind, sw.pid, sw.current], load: () => loadOptions(sw) };
  return <Switcher label={title} source={source} placeholder={PLACEHOLDER[sw.kind]} />;
}
