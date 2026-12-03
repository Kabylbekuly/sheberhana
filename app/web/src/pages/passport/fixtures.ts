import type { Passport, PassportDraft } from "@sheberhana/shared";
import { readiness } from "../../test/fixtures.ts";

/** Паспорт для тестов: по умолчанию пустой, свежий и без WORKFLOW.md. */
export function passport(over: Partial<Passport> = {}): Passport {
  return {
    project_id: 1,
    name: "sheberhana",
    description: "",
    stack: [],
    goal: "",
    rules: "",
    links: [],
    commands: { check: "", check_fast: "", setup: "" },
    preview: null,
    workflow: { exists: false, branch: "main", done: [], protected: [], errors: [] },
    conflict_zones: [],
    append_only: [],
    readiness: readiness(),
    freshness: { updated: null, merged_since: 0 },
    has_draft: false,
    ...over,
  };
}

export function passportDraft(over: Partial<PassportDraft> = {}): PassportDraft {
  return { project_id: 1, created: "2026-11-30 12:00", engine: "claude", model: "opus", run_id: 7, ...over };
}
