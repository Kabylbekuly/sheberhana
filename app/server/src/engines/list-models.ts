import { execFile } from "node:child_process";
import { defaultAgyBin } from "./antigravity.ts";
import { codexProcessEnv } from "./codex.ts";
import type { EngineAdapter, ListedModel } from "./types.ts";

/**
 * Список моделей, которые CLI движка готов запустить (без обращения к модели). Проба 07.12.2026:
 * - codex 0.173: `codex debug models` — JSON `{models: [{slug, display_name, visibility}]}`; `visibility: "hide"` —
 *   служебные и старые модели, в выбор CLI они не попадают, и здесь тоже пропускаются;
 * - agy 1.5: `agy models` — строки «id<TAB>имя», первая — «Fetching available models...»;
 * - qwen: `qwen --list-models` — «MODEL», затем строки «Имя (провайдер/id)»; в `--model` идёт id без провайдера.
 * У claude и gemini такой команды нет: список у них не ищется.
 */

const TIMEOUT_MS = 30_000;

export function parseCodexModels(stdout: string): ListedModel[] {
  const data: unknown = JSON.parse(stdout);
  const models = (data as { models?: unknown }).models;
  if (!Array.isArray(models)) throw new Error("codex debug models: нет поля models");
  const out: ListedModel[] = [];
  for (const m of models as Record<string, unknown>[]) {
    if (typeof m.slug !== "string" || !m.slug || m.visibility === "hide") continue;
    out.push({ model_id: m.slug, name: typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug });
  }
  return out;
}

export function parseAgyModels(stdout: string): ListedModel[] {
  const out: ListedModel[] = [];
  for (const line of stdout.split("\n")) {
    const [id, name] = line.split("\t").map((s) => s.trim());
    if (!id || name === undefined || /\s/.test(id)) continue;
    out.push({ model_id: id, name: name || id });
  }
  return out;
}

export function parseQwenModels(stdout: string): ListedModel[] {
  const out: ListedModel[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^(.+?)\s*\(([^()\s]+)\)\s*$/.exec(line.trim());
    if (!m) continue;
    const full = m[2]!;
    const id = full.slice(full.lastIndexOf("/") + 1);
    if (id) out.push({ model_id: id, name: m[1]!.trim() || id });
  }
  return out;
}

function dedupe(models: ListedModel[]): ListedModel[] {
  const seen = new Set<string>();
  return models.filter((m) => (seen.has(m.model_id) ? false : (seen.add(m.model_id), true)));
}

/** Запуск команды списка: окружение без токенов и переменных сервиса (как у пробы codex). */
export function modelLister(
  bin: string,
  args: string[],
  parse: (stdout: string) => ListedModel[],
  env: NodeJS.ProcessEnv = process.env,
): () => Promise<ListedModel[]> {
  return () =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        { env: codexProcessEnv(env, {}), timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const tail = String(stderr).trim().split("\n").slice(-3).join("\n");
            reject(new Error(tail || err.message));
            return;
          }
          try {
            const models = dedupe(parse(String(stdout)));
            // пустой список — не «новых нет»: CLI так отвечает без входа или при сбое у провайдера (qwen: «no models available»)
            if (models.length === 0) {
              const said = `${String(stderr)}\n${String(stdout)}`.trim().split("\n").filter(Boolean).slice(-2).join(" ");
              reject(new Error(said ? `CLI не вернул моделей: ${said}` : "CLI не вернул моделей"));
              return;
            }
            resolve(models);
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        },
      );
    });
}

/** Движки сервиса с командой списка моделей; движки без неё возвращаются как есть. */
export function withModelLists(engines: Record<string, EngineAdapter>, env: NodeJS.ProcessEnv = process.env): Record<string, EngineAdapter> {
  const listers: Record<string, () => Promise<ListedModel[]>> = {
    codex: modelLister("codex", ["debug", "models"], parseCodexModels, env),
    antigravity: modelLister(defaultAgyBin(env), ["models"], parseAgyModels, env),
    qwen: modelLister("qwen", ["--list-models"], parseQwenModels, env),
  };
  const out: Record<string, EngineAdapter> = {};
  for (const [name, adapter] of Object.entries(engines)) {
    const listModels = Object.hasOwn(listers, name) ? listers[name] : undefined;
    out[name] = listModels && !adapter.listModels ? { ...adapter, listModels } : adapter;
  }
  return out;
}
