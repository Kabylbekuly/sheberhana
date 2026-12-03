import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { attachmentType, safeFileName, uniqueFileName } from "@sheberhana/shared";
import { deleteTaskFile, listTaskFiles, qk, taskFileUrl, uploadTaskFile } from "../api.ts";
import type { FileResolver } from "../markdown/Markdown.tsx";

/** Вложение в списке: на сервисе или ещё в браузере (новая задача, идёт загрузка). */
export interface FileItem {
  name: string;
  size: number;
  type: string;
  url: string;
  /** Ещё не на сервисе. */
  pending: boolean;
}

interface Pending {
  name: string;
  file: Blob;
  url: string;
}

/** Имя для файла без имени (скриншот из буфера обмена приходит как `image.png`). */
function baseName(file: File): string {
  const n = file.name?.trim();
  if (n && !/^image\.(png|jpe?g|gif|webp)$/i.test(n)) return n;
  const ext = (file.type.split("/")[1] ?? "png").replace("jpeg", "jpg");
  const d = new Date();
  const pad = (x: number) => String(x).padStart(2, "0");
  return `screenshot-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
}

/**
 * Вложения задачи. У существующей задачи файл сразу уходит на сервис; у новой — ждёт в браузере
 * и загружается `flush(id)` после создания. Имя считается сразу (как на сервисе), поэтому ссылку
 * `attachment:<имя>` можно вставить в текст до окончания загрузки.
 */
export function useTaskFiles(pid: number, taskId?: string) {
  const qc = useQueryClient();
  const server = useQuery({
    queryKey: qk.taskFiles(pid, taskId ?? ""),
    queryFn: () => listTaskFiles(pid, taskId ?? ""),
    enabled: taskId !== undefined,
  });
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState<unknown>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  useEffect(() => () => pendingRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  const items = useMemo<FileItem[]>(() => {
    const local = pending.map((p) => ({ name: p.name, size: p.file.size, type: attachmentType(p.name), url: p.url, pending: true }));
    const names = new Set(local.map((p) => p.name));
    const remote = (server.data ?? [])
      .filter((a) => !names.has(a.name))
      .map((a) => ({ ...a, pending: false }));
    return [...remote, ...local];
  }, [pending, server.data]);

  const refresh = useCallback(
    () => qc.invalidateQueries({ queryKey: qk.taskFiles(pid, taskId ?? "") }),
    [qc, pid, taskId],
  );

  /** Добавляет файлы; возвращает их имена в задаче (по ним ссылки `attachment:`). */
  const add = useCallback(
    (files: File[]): string[] => {
      const taken = new Set(items.map((i) => i.name));
      const added: Pending[] = [];
      for (const f of files) {
        const name = uniqueFileName(safeFileName(baseName(f)), taken);
        taken.add(name);
        added.push({ name, file: f, url: URL.createObjectURL(f) });
      }
      if (added.length === 0) return [];
      setPending((p) => [...p, ...added]);
      setError(null);
      if (taskId !== undefined) {
        void (async () => {
          for (const a of added) {
            try {
              await uploadTaskFile(pid, taskId, a.file, a.name);
            } catch (e) {
              setError(e);
            }
          }
          await refresh();
          setPending((p) => p.filter((x) => !added.includes(x)));
          added.forEach((a) => URL.revokeObjectURL(a.url));
        })();
      }
      return added.map((a) => a.name);
    },
    [items, pid, taskId, refresh],
  );

  const remove = useCallback(
    async (name: string) => {
      const local = pendingRef.current.find((p) => p.name === name);
      if (local) {
        URL.revokeObjectURL(local.url);
        setPending((p) => p.filter((x) => x !== local));
        if (taskId === undefined) return;
      }
      if (taskId === undefined) return;
      try {
        await deleteTaskFile(pid, taskId, name);
      } catch (e) {
        setError(e);
      }
      await refresh();
    },
    [pid, taskId, refresh],
  );

  /** Загружает отложенные файлы новой задачи после её создания. */
  const flush = useCallback(
    async (id: string) => {
      for (const p of pendingRef.current) await uploadTaskFile(pid, id, p.file, p.name);
    },
    [pid],
  );

  const resolve = useCallback<FileResolver>(
    (name) => {
      const local = pending.find((p) => p.name === name);
      if (local) return local.url;
      if (taskId !== undefined) return taskFileUrl(pid, taskId, name);
      return undefined;
    },
    [pending, pid, taskId],
  );

  return { items, add, remove, flush, resolve, error, uploading: taskId !== undefined && pending.length > 0 };
}

export type TaskFiles = ReturnType<typeof useTaskFiles>;
