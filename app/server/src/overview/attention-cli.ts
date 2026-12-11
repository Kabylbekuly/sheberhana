import type { DatabaseSync } from "node:sqlite";
import type { AttentionItem } from "@sheberhana/shared";
import { outdatedClis } from "../engines/cli-versions.ts";

// Пункты «Ждёт меня» вида cli_outdated: установленный CLI движка старее версии, нужной моделям его агентов.
// Версии берутся из кэша (engines/cli-versions.ts), probe здесь не запускается. Не относится к проекту.

export function cliOutdatedItems(db: DatabaseSync, now: string): AttentionItem[] {
  return outdatedClis(db).map((s) => {
    const item: AttentionItem = {
      kind: "cli_outdated",
      project_id: 0,
      project_name: "",
      task_id: null,
      title: null,
      text: `CLI ${s.engine} ${s.installed} старее нужной ${s.required} (модели: ${s.models.join(", ")})`,
      time: now,
      who: s.engine,
      engine: s.engine,
      cli_installed: s.installed,
      cli_required: s.required,
    };
    if (s.update_command !== null) item.cli_update_command = s.update_command;
    return item;
  });
}
