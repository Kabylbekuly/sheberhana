import { SelectField } from "@/components/app";
import { NOBODY, assignable, personOptions, useAssignees } from "../task/human/people.ts";

// «Кто делает: ИИ / человек» в форме задачи (SPR-46-WEB-HUMAN_ASSIGN). Для человека — исполнитель из участников
// проекта; поля исполнителя-агента (файлы, движок, проверка) форма скрывает. Задача для человека создаётся
// обычной, затем назначается (`POST …/assign`) — назначение и делает её задачей для человека.

export type WhoKind = "ai" | "human";

const KINDS: { value: WhoKind; label: string }[] = [
  { value: "ai", label: "ИИ — исполнитель-агент" },
  { value: "human", label: "Человек" },
];

export function WhoDoes({
  pid,
  kind,
  assignee,
  kindLocked,
  onKind,
  onAssignee,
}: {
  pid: number;
  kind: WhoKind;
  /** id пользователя строкой; пусто — не назначена. */
  assignee: string;
  /** Почему вид не меняется (задача уже для человека или её уже делают); нет — можно менять. */
  kindLocked?: string | undefined;
  onKind: (k: WhoKind) => void;
  onAssignee: (v: string) => void;
}) {
  const people = useAssignees(pid, kind === "human");
  const options = personOptions(assignable(people.data ?? []));
  if (assignee !== NOBODY && !options.some((o) => o.value === assignee)) options.push({ value: assignee, label: `человек №${assignee}` });
  return (
    <>
      <SelectField
        label="Кто делает"
        options={KINDS}
        value={kind}
        disabled={!!kindLocked}
        hint={kindLocked}
        onChange={(e) => onKind(e.target.value as WhoKind)}
      />
      {kind === "human" ? (
        <SelectField
          label="Исполнитель"
          options={options}
          value={assignee}
          hint={
            people.isError
              ? "Список участников не загрузился — назначить можно позже на странице задачи"
              : !people.data
                ? "Загружаю участников проекта…"
                : "участник проекта; задачу он закрывает сам кнопкой «Готово»"
          }
          onChange={(e) => onAssignee(e.target.value)}
        />
      ) : null}
    </>
  );
}
