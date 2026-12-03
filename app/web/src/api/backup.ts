import { BackupStatusSchema, OffsiteRunSchema } from "@sheberhana/shared";
import type { BackupStatus, OffsiteRun, OffsiteSettingsInput } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- резервная копия базы

export const getBackup = (): Promise<BackupStatus> => request(BackupStatusSchema, "GET", "/api/backup");
export const updateBackup = (body: OffsiteSettingsInput): Promise<BackupStatus> =>
  request(BackupStatusSchema, "PUT", "/api/backup", body);
export const runBackup = (): Promise<OffsiteRun> => request(OffsiteRunSchema, "POST", "/api/backup/run", {});

export const backupKeys = {
  backup: () => ["backup"] as const,
};
