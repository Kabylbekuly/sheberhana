import { AttachmentSchema } from "@sheberhana/shared";
import type { Attachment } from "@sheberhana/shared";
import { T, failure, list, request, requestEmpty } from "./client.ts";

// --- вложения задачи (скриншоты, видео, файлы)

export const listTaskFiles = (pid: number, id: string): Promise<Attachment[]> =>
  request(list(AttachmentSchema), "GET", `${T(pid, id)}/files`);
/** Загрузка файла как есть (`application/octet-stream`); имя сервис приводит к безопасному виду. */
export async function uploadTaskFile(pid: number, id: string, file: Blob, name: string): Promise<Attachment> {
  const res = await fetch(`${T(pid, id)}/files?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
  if (!res.ok) throw await failure(res);
  return AttachmentSchema.parse(await res.json());
}
export const deleteTaskFile = (pid: number, id: string, name: string): Promise<void> =>
  requestEmpty("DELETE", `${T(pid, id)}/files/${encodeURIComponent(name)}`);
/** Адрес вложения задачи (для `<img>`, `<video>`, ссылки). */
export const taskFileUrl = (pid: number, id: string, name: string): string =>
  `${T(pid, id)}/files/${encodeURIComponent(name)}`;

export const filesKeys = {
  taskFiles: (pid: number, id: string) => ["tasks", pid, id, "files"] as const,
};
