import type { KbDiffLine } from "@sheberhana/shared";

// Построчная разница двух текстов через наибольшую общую подпоследовательность. Модуль чистый.

/** Больше стольких ячеек таблицы НОП не считаем — отдаём упрощённый ответ. */
const MAX_CELLS = 4_000_000;

function lines(s: string): string[] {
  return s === "" ? [] : s.split("\n");
}

export function diffLines(a: string, b: string): KbDiffLine[] {
  const x = lines(a);
  const y = lines(b);
  const out: KbDiffLine[] = [];

  // Общие начало и конец не участвуют в таблице.
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;

  for (let i = 0; i < head; i++) out.push({ op: "same", text: x[i]! });

  const xs = x.slice(head, x.length - tail);
  const ys = y.slice(head, y.length - tail);
  const n = xs.length;
  const m = ys.length;

  if ((n + 1) * (m + 1) > MAX_CELLS) {
    for (const t of xs) out.push({ op: "del", text: t });
    for (const t of ys) out.push({ op: "add", text: t });
  } else {
    // dp[i][j] — длина НОП для xs[i..] и ys[j..].
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          xs[i] === ys[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (xs[i] === ys[j]) {
        out.push({ op: "same", text: xs[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
        out.push({ op: "del", text: xs[i]! });
        i++;
      } else {
        out.push({ op: "add", text: ys[j]! });
        j++;
      }
    }
    for (; i < n; i++) out.push({ op: "del", text: xs[i]! });
    for (; j < m; j++) out.push({ op: "add", text: ys[j]! });
  }

  for (let i = x.length - tail; i < x.length; i++) out.push({ op: "same", text: x[i]! });
  return out;
}
