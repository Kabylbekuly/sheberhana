import { engineHasModel } from "./pick-agent.ts";

// Модель запуска под движок: модель чужого провайдера (claude-opus-5-5 на codex) движок не примет — сбрасываем до старта.

type CatalogModel = { model_id: string; engine?: string; provider: string };

/**
 * Модель есть у движка или её нет в каталоге вовсе (владелец мог указать новую модель движка) — `{ model }` как есть;
 * модель есть в каталоге только у других провайдеров — `{ dropped }`, запуск на модели движка по умолчанию.
 */
export function fitModel(models: CatalogModel[], engine: string, model: string | undefined): { model?: string; dropped?: string } {
  if (!model) return {};
  if (engineHasModel(models, engine, model)) return { model };
  if (!models.some((m) => m.model_id === model)) return { model };
  return { dropped: model };
}
