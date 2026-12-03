import { alignParas } from "./align.ts";
import { type ParaAnchor, joinDoc, paragraphTexts, splitDoc } from "./anchors.ts";

// Трёхстороннее слияние тел рабочего документа по абзацам (SPR-54-EPIC-WORK_DOC).
// Текст не теряется ни в каком случае: при конфликте обе версии абзаца стоят подряд. Без DOM и сети.

/** Пометка перед чужой версией абзаца, изменённого по-разному. */
export const MERGE_CONFLICT_MARK = "Изменено с другого устройства:";

interface Item {
  text: string;
  keys: string[];
}

function items(body: string): Item[] {
  const { text, anchors } = splitDoc(body);
  const out = paragraphTexts(text).map((t) => ({ text: t, keys: [] as string[] }));
  for (const a of anchors) out[a.para]?.keys.push(a.key);
  return out;
}

/** Что сторона сделала с абзацем base: оставила, удалила или изменила; и что вставила перед каждым абзацем base. */
interface SideEdits {
  fate: ({ kind: "keep" | "edit"; item: Item } | { kind: "del" })[];
  /** ins[i] — новые абзацы перед абзацем base i; ins[base.length] — в конце. */
  ins: Item[][];
}

function sideEdits(base: Item[], side: Item[]): SideEdits {
  const map = alignParas(
    base.map((i) => i.text),
    side.map((i) => i.text),
  );
  const fate: SideEdits["fate"] = map.map((s, b) => {
    if (s === null) return { kind: "del" };
    return { kind: side[s].text === base[b].text ? "keep" : "edit", item: side[s] };
  });
  const slotOf: (number | null)[] = side.map(() => null);
  map.forEach((s, b) => {
    if (s !== null) slotOf[s] = b;
  });
  const ins: Item[][] = Array.from({ length: base.length + 1 }, () => []);
  // несопоставленный абзац встаёт перед следующим сопоставленным (сопоставление монотонно)
  let slot = base.length;
  for (let s = side.length - 1; s >= 0; s--) {
    const mapped = slotOf[s];
    if (mapped !== null) slot = mapped;
    else ins[slot].unshift(side[s]);
  }
  return { fate, ins };
}

/**
 * Слияние base → mine и base → theirs (тела с якорями). Правки в разных абзацах сливаются, одинаковые не дублируются;
 * абзац, изменённый по-разному (или изменённый с одной стороны и удалённый с другой), даёт `clean: false`,
 * и в теле стоят моя версия и их версия с пометкой {@link MERGE_CONFLICT_MARK}.
 * Якоря: добавленные любой стороной остаются, убранные любой стороной уходят.
 */
export function mergeDocs(base: string, mine: string, theirs: string): { body: string; clean: boolean } {
  if (mine === theirs || theirs === base) return { body: mine, clean: true };
  if (mine === base) return { body: theirs, clean: true };

  const b = items(base);
  const m = items(mine);
  const t = items(theirs);
  const em = sideEdits(b, m);
  const et = sideEdits(b, t);

  const baseKeys = new Set(b.flatMap((i) => i.keys));
  const mineKeys = new Set(m.flatMap((i) => i.keys));
  const theirKeys = new Set(t.flatMap((i) => i.keys));
  const removed = (k: string) => baseKeys.has(k) && (!mineKeys.has(k) || !theirKeys.has(k));
  const addsKeys = (i: Item) => i.keys.some((k) => !baseKeys.has(k));

  const out: Item[] = [];
  let clean = true;
  const push = (text: string, ...keyLists: string[][]) => out.push({ text, keys: keyLists.flat() });
  const conflict = (mineItem: Item | null, theirItem: Item | null) => {
    clean = false;
    if (mineItem) push(mineItem.text, mineItem.keys);
    if (theirItem) {
      push(MERGE_CONFLICT_MARK);
      push(theirItem.text, theirItem.keys);
    }
  };
  const pushInserts = (mi: Item[], ti: Item[]) => {
    const from = out.length;
    for (const i of mi) push(i.text, i.keys);
    const mineNew = out.slice(from);
    for (const i of ti) {
      // одинаковая вставка с обеих сторон — один раз
      const k = mineNew.findIndex((o) => o.text === i.text);
      if (k >= 0) mineNew.splice(k, 1)[0].keys.push(...i.keys);
      else push(i.text, i.keys);
    }
  };

  for (let i = 0; i <= b.length; i++) {
    pushInserts(em.ins[i], et.ins[i]);
    if (i === b.length) break;
    const fm = em.fate[i];
    const ft = et.fate[i];
    if (fm.kind === "del" && ft.kind === "del") continue;
    if (fm.kind === "del" || ft.kind === "del") {
      const kept = fm.kind === "del" ? ft : fm;
      if (kept.kind === "del") continue;
      // удалён одной стороной: правка или новый якорь другой стороны — конфликт, текст остаётся
      if (kept.kind === "edit" || addsKeys(kept.item)) {
        if (fm.kind === "del") conflict(null, kept.item);
        else conflict(kept.item, null);
      }
      continue;
    }
    if (ft.kind === "keep") push(fm.item.text, fm.item.keys, ft.item.keys);
    else if (fm.kind === "keep" || fm.item.text === ft.item.text) push(ft.item.text, fm.item.keys, ft.item.keys);
    else conflict(fm.item, ft.item);
  }

  const seen = new Set<string>();
  const anchors: ParaAnchor[] = [];
  out.forEach((item, para) => {
    for (const key of item.keys) {
      if (removed(key) || seen.has(key)) continue;
      seen.add(key);
      anchors.push({ key, para });
    }
  });
  const text = out.map((i) => i.text).join("\n\n") + (mine.endsWith("\n") ? "\n" : "");
  return { body: joinDoc(text, anchors), clean };
}
