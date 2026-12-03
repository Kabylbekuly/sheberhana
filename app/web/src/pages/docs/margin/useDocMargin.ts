import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocMargin, DocMarginLink, Task } from "@sheberhana/shared";

import { getDocMargin, qk } from "../../../api.ts";
import { subscribeEvents } from "../../../events.ts";
import { type ParaAnchor, resolvePending } from "../text/anchors.ts";
import type { DocEditorHandle } from "../editor/useDocEditor.ts";

/** Связь, привязанная к абзацу видимого текста. */
export interface PlacedLink {
  link: DocMarginLink;
  para: number;
}

export interface DocMarginState {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => void;
  /** Связи с найденным абзацем — по порядку абзацев (внутри абзаца — порядок связей). */
  placed: PlacedLink[];
  /** Связи, ни один ключ которых не найден в тексте: абзац удалён, задача осталась. */
  detached: DocMarginLink[];
}

/** Ключи, по которым связь ищет свой абзац: якорь связи и ID задачи. */
function linkKeys(link: DocMarginLink): string[] {
  return link.task_id !== null && link.task_id !== link.anchor ? [link.anchor, link.task_id] : [link.anchor];
}

/** Сопоставить связи с абзацами по якорям редактора. */
export function placeLinks(
  links: readonly DocMarginLink[],
  anchors: readonly ParaAnchor[],
): { placed: PlacedLink[]; detached: DocMarginLink[] } {
  // Map, а не объект: ключ из данных может совпасть с именем из прототипа
  const paraByKey = new Map<string, number>();
  for (const a of anchors) if (!paraByKey.has(a.key)) paraByKey.set(a.key, a.para);
  const placed: PlacedLink[] = [];
  const detached: DocMarginLink[] = [];
  for (const link of links) {
    let para: number | undefined;
    for (const k of linkKeys(link)) {
      para = paraByKey.get(k);
      if (para !== undefined) break;
    }
    if (para === undefined) detached.push(link);
    else placed.push({ link, para });
  }
  // sort устойчив: связи одного абзаца держат порядок
  placed.sort((a, b) => a.para - b.para);
  return { placed, detached };
}

/** Снимок задачи на полях после `task.changed`; задачи нет среди связей — тот же объект. */
export function patchMarginTask(margin: DocMargin, task: Task): DocMargin {
  let changed = false;
  const links = margin.links.map((l) => {
    if (l.task_id !== task.id && l.task?.id !== task.id) return l;
    changed = true;
    return {
      ...l,
      task: { id: task.id, title: task.title, status: task.status, owner: task.owner ?? null },
    };
  });
  return changed ? { ...margin, links } : margin;
}

/**
 * Поля рабочего документа: связи абзацев с задачами и их живой статус. `task.changed` правит снимок задачи
 * в кэше без запроса, `kb.changed` этого документа перечитывает поля. Когда у связи появился `task_id`,
 * ожидающий якорь `link-<id>` переписывается на ID задачи (уйдёт обычным автосохранением; наблюдатель не пишет).
 */
export function useDocMargin(pid: number, docId: number, editor: DocEditorHandle): DocMarginState {
  const valid = Number.isInteger(pid) && pid > 0 && Number.isInteger(docId) && docId > 0;
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: qk.docMargin(pid, docId),
    queryFn: () => getDocMargin(pid, docId),
    enabled: valid,
  });

  useEffect(() => {
    if (!valid) return;
    const key = qk.docMargin(pid, docId);
    return subscribeEvents((e) => {
      if (e.type === "task.changed" && e.project_id === pid) {
        qc.setQueryData<DocMargin>(key, (prev) => (prev ? patchMarginTask(prev, e.task) : prev));
      } else if (e.type === "kb.changed" && e.project_id === pid && (e.page_id === docId || e.page_id === null)) {
        void qc.invalidateQueries({ queryKey: key, exact: true });
      }
    });
  }, [qc, pid, docId, valid]);

  const links = query.data?.links;
  const { readOnly, replaceAnchors, anchors, doc } = editor;
  const loaded = doc !== undefined;

  useEffect(() => {
    if (readOnly || !loaded || !links || links.length === 0) return;
    replaceAnchors((current) => resolvePending(current, links));
  }, [links, anchors, readOnly, loaded, replaceAnchors]);

  const { placed, detached } = useMemo(() => placeLinks(links ?? [], anchors), [links, anchors]);

  return {
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    refetch: () => void query.refetch(),
    placed,
    detached,
  };
}
