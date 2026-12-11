import fs from "node:fs";
import { z } from "zod";

const RuleSchema = z.object({
  /** Точный id модели или префикс с «*» в конце. */
  model_id: z.string().min(1),
  min_version: z.string().refine((v) => parseVersion(v) !== null, "версия вида x.y.z"),
});

const EngineSchema = z.object({
  update_command: z.string().min(1).optional(),
  rules: z.array(RuleSchema),
});

const FileSchema = z.record(z.string(), EngineSchema);

export type CliRequirements = z.infer<typeof FileSchema>;

export type CliCheckResult =
  | { ok: true }
  | { ok: false; required: string; models: string[] };

/** Проверка содержимого файла требований; бросает при неверной форме. */
export function parseCliRequirements(data: unknown): CliRequirements {
  return FileSchema.parse(data);
}

export function loadCliRequirements(
  file: string | URL = new URL("./cli-requirements.json", import.meta.url),
): CliRequirements {
  return parseCliRequirements(JSON.parse(fs.readFileSync(file, "utf8")));
}

let cached: CliRequirements | null = null;
function defaults(): CliRequirements {
  return (cached ??= loadCliRequirements());
}

/** Достаёт x.y.z из строки (суффикс «-beta» отбрасывается); нет версии — null. */
export function parseVersion(raw: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** <0, 0, >0 как у sort; null, если любая из версий не распознана. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

function ruleMatches(pattern: string, modelId: string): boolean {
  return pattern.endsWith("*") ? modelId.startsWith(pattern.slice(0, -1)) : pattern === modelId;
}

/** Минимальная версия для модели: наибольшая из подходящих правил; нет правил — null. */
export function requiredVersion(
  engine: string,
  modelId: string,
  req: CliRequirements = defaults(),
): string | null {
  if (!Object.hasOwn(req, engine)) return null;
  let best: string | null = null;
  for (const rule of req[engine]!.rules) {
    if (!ruleMatches(rule.model_id, modelId)) continue;
    if (best === null || (compareVersions(rule.min_version, best) ?? 0) > 0) best = rule.min_version;
  }
  return best;
}

/**
 * Подходит ли установленная версия CLI для моделей. Нераспознанную версию
 * устаревшей не считаем. В `required` — наибольшая минимальная версия среди
 * моделей, `models` — те модели, которым установленная версия не подходит.
 */
export function checkCli(
  engine: string,
  installedRaw: string,
  modelIds: string[],
  req: CliRequirements = defaults(),
): CliCheckResult {
  if (!parseVersion(installedRaw)) return { ok: true };
  let required: string | null = null;
  const models: string[] = [];
  for (const id of modelIds) {
    const min = requiredVersion(engine, id, req);
    if (min === null) continue;
    if ((compareVersions(installedRaw, min) ?? 0) >= 0) continue;
    models.push(id);
    if (required === null || (compareVersions(min, required) ?? 0) > 0) required = min;
  }
  return required === null ? { ok: true } : { ok: false, required, models };
}

export function updateCommand(engine: string, req: CliRequirements = defaults()): string | null {
  return Object.hasOwn(req, engine) ? (req[engine]!.update_command ?? null) : null;
}
