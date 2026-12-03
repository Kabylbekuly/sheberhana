import { HealthSchema } from "@sheberhana/shared";
import type { Health } from "@sheberhana/shared";
import { request } from "./client.ts";

// --- здоровье

export async function fetchHealth(): Promise<Health> {
  return request(HealthSchema, "GET", "/api/health");
}
