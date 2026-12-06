/**
 * pickOption(user, field, value | label | [..]) — выбрать пункт в едином `Select` (components/ui/select.tsx)
 * так же, как это делает человек: открыть список щелчком по полю и щёлкнуть пункт. Пункт ищется по значению
 * (`data-option-value`), затем по видимой подписи. Для обычного `<select>` — `user.selectOptions`.
 *
 * selectedValue(field) — значение, выбранное в поле (`value` кнопки-поля или `<select>`).
 * optionLabels(user, field) — подписи пунктов: открывает список, читает и закрывает его клавишей Esc.
 */
import { screen, within } from "@testing-library/react";

interface Clicker {
  click: (el: Element) => Promise<void>;
  keyboard: (text: string) => Promise<void>;
  selectOptions: (el: Element, values: string | string[]) => Promise<void>;
}

function listOf(field: Element): HTMLElement {
  const id = field.getAttribute("aria-controls");
  const list = id ? document.getElementById(id)?.querySelector<HTMLElement>("[role=listbox]") : null;
  if (!list) throw new Error(`список поля «${field.getAttribute("aria-label") ?? field.id}» не открылся`);
  return list;
}

async function open(user: Clicker, field: Element): Promise<HTMLElement> {
  if (field.getAttribute("aria-expanded") !== "true") await user.click(field);
  return listOf(field);
}

export async function pickOption(user: Clicker, field: Element, values: string | number | readonly (string | number)[]): Promise<void> {
  if (field instanceof HTMLSelectElement) {
    await user.selectOptions(field, ([] as (string | number)[]).concat(values as never).map(String));
    return;
  }
  for (const raw of ([] as (string | number)[]).concat(values as never)) {
    const v = String(raw);
    const list = await open(user, field);
    const items = within(list).queryAllByRole("option");
    const item =
      items.find((o) => o.getAttribute("data-option-value") === v) ?? items.find((o) => o.textContent?.trim() === v);
    if (!item) {
      const seen = items.map((o) => `${o.getAttribute("data-option-value")}=${o.textContent?.trim()}`).join(", ");
      throw new Error(`в списке нет пункта «${v}»; есть: ${seen}`);
    }
    await user.click(item);
  }
}

export function selectedValue(field: Element): string {
  return (field as HTMLButtonElement | HTMLSelectElement).value;
}

export async function optionLabels(user: Clicker, field: Element): Promise<string[]> {
  const list = await open(user, field);
  const labels = within(list)
    .queryAllByRole("option")
    .map((o) => o.textContent?.trim() ?? "");
  await user.keyboard("{Escape}");
  return labels;
}

/** Открытый сейчас список (для проверок по `within`). */
export function openList(): HTMLElement {
  return screen.getByRole("listbox");
}
