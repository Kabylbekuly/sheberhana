// Сопоставление абзацев двух версий текста: на нём стоят перенос якорей (anchors.ts) и слияние (merge.ts).
// Чистые функции: без DOM и сети.

/** Слова абзаца без регистра и знаков — для похожести. */
function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w !== ""),
  );
}

/** Похожесть абзацев: доля общих слов (2·общие / (слова a + слова b)), от 0 до 1. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return (2 * common) / (wa.size + wb.size);
}

/** Абзацы похожи, если общих слов больше половины. */
export const SIMILAR_OVER = 0.5;

/** Пары равных абзацев (наибольшая общая подпоследовательность), по возрастанию обоих индексов. */
function commonPairs(base: readonly string[], side: readonly string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let head = 0;
  while (head < base.length && head < side.length && base[head] === side[head]) {
    pairs.push([head, head]);
    head++;
  }
  let tail = 0;
  while (
    tail < base.length - head &&
    tail < side.length - head &&
    base[base.length - 1 - tail] === side[side.length - 1 - tail]
  ) {
    tail++;
  }
  const n = base.length - head - tail;
  const m = side.length - head - tail;
  if (n > 0 && m > 0) {
    // lcs[i*(m+1)+j] — длина общей подпоследовательности хвостов base[head+i..], side[head+j..]
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] =
          base[head + i] === side[head + j]
            ? lcs[(i + 1) * w + j + 1] + 1
            : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (base[head + i] === side[head + j]) {
        pairs.push([head + i, head + j]);
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
        i++;
      } else {
        j++;
      }
    }
  }
  for (let k = tail - 1; k >= 0; k--) pairs.push([base.length - 1 - k, side.length - 1 - k]);
  return pairs;
}

/**
 * Куда ушёл каждый абзац base в side: индекс абзаца side или null (удалён).
 * Равные абзацы сопоставляются по общей подпоследовательности; между ними изменённые абзацы —
 * по порядку, если их столько же, иначе по похожести (больше половины общих слов) с сохранением порядка.
 * Сопоставление монотонно: индексы side растут вместе с индексами base.
 */
export function alignParas(base: readonly string[], side: readonly string[]): (number | null)[] {
  const map: (number | null)[] = base.map(() => null);
  const pairs = commonPairs(base, side);
  let prevB = -1;
  let prevS = -1;
  const fillGap = (b0: number, b1: number, s0: number, s1: number) => {
    if (b1 <= b0 || s1 <= s0) return;
    if (b1 - b0 === s1 - s0) {
      for (let k = 0; k < b1 - b0; k++) map[b0 + k] = s0 + k;
      return;
    }
    let last = s0 - 1;
    for (let b = b0; b < b1; b++) {
      let best = -1;
      let bestScore = SIMILAR_OVER;
      for (let s = last + 1; s < s1; s++) {
        const score = similarity(base[b], side[s]);
        if (score > bestScore) {
          best = s;
          bestScore = score;
        }
      }
      if (best >= 0) {
        map[b] = best;
        last = best;
      }
    }
  };
  for (const [b, s] of pairs) {
    fillGap(prevB + 1, b, prevS + 1, s);
    map[b] = s;
    prevB = b;
    prevS = s;
  }
  fillGap(prevB + 1, base.length, prevS + 1, side.length);
  return map;
}
