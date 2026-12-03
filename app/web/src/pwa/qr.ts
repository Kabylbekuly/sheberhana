/**
 * Минимальный кодировщик QR-кода (ISO/IEC 18004) без зависимостей:
 * байтовый режим (UTF-8), уровень коррекции M, версии 1–10 (до 213 байт — достаточно для любой ссылки входа).
 */

export interface QrMatrix {
  version: number;
  size: number;
  /** Матрица `size × size`: `true` — тёмный модуль, `false` — светлый. */
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  dataCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  align: readonly number[];
}

/** Параметры ISO/IEC 18004 (таблицы 7 и 9) для уровня коррекции M, версии 1–10. */
const VERSIONS_M: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, align: [] },
  { version: 2, dataCodewords: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { version: 3, dataCodewords: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { version: 4, dataCodewords: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { version: 5, dataCodewords: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { version: 6, dataCodewords: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { version: 7, dataCodewords: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, dataCodewords: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, align: [6, 24, 42] },
  { version: 9, dataCodewords: 182, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, align: [6, 26, 46] },
  { version: 10, dataCodewords: 216, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, align: [6, 28, 50] },
];

/** Максимальная длина строки в байтах UTF-8 (версия 10, уровень M). */
export const QR_MAX_BYTES = 213;

// --- Поле Галуа GF(256) с многочленом x^8 + x^4 + x^3 + x^2 + 1 (0x11d)

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

/** Многочлен-генератор Рида-Соломона степени `ecLen`. */
function rsGenerator(ecLen: number): number[] {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

/** Байты коррекции ошибок Рида-Соломона для одного блока данных. */
export function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    for (let i = 0; i < ecLen - 1; i++) rem[i] = rem[i + 1]!;
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
}

function pickVersion(byteLen: number): VersionSpec | null {
  for (const spec of VERSIONS_M) {
    const countBits = spec.version < 10 ? 8 : 16;
    if (4 + countBits + byteLen * 8 <= spec.dataCodewords * 8) return spec;
  }
  return null;
}

/** Собрать поток данных с заголовком байтового режима, терминатором и байтами дополнения 0xEC / 0x11. */
function buildDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  // 0100 — байтовый режим
  push(0b0100, 4);
  push(bytes.length, spec.version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);

  const capBits = spec.dataCodewords * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(spec.dataCodewords);
  let pos = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
    out[pos++] = v;
  }
  const pad = [0xec, 0x11];
  for (let i = 0; pos < spec.dataCodewords; i++) out[pos++] = pad[i & 1]!;
  return out;
}

/** Разбить данные на блоки, посчитать коррекцию ошибок и перемежать кодовые слова по ISO/IEC 18004. */
function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const blk = data.subarray(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const blk = data.subarray(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock));
  }

  const maxData = Math.max(spec.g1Data, spec.g2Data);
  const total = spec.dataCodewords + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const result = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) if (i < blk.length) result[pos++] = blk[i]!;
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) result[pos++] = ec[i]!;
  }
  return result;
}

function bchRemainder(val: number, gen: number, genBits: number): number {
  let rem = val;
  for (let shift = 31; shift >= genBits - 1; shift--) {
    if (rem & (1 << shift)) rem ^= gen << (shift - (genBits - 1));
  }
  return rem;
}

/** 15-битная информация формата для уровня M (индикатор 00) и маски 0..7. */
function formatInfoBits(mask: number): number {
  const data = (0b00 << 3) | (mask & 7);
  const rem = bchRemainder(data << 10, 0x537, 11);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-битная информация версии для версий ≥ 7. */
function versionInfoBits(version: number): number {
  const rem = bchRemainder(version << 12, 0x1f25, 13);
  return (version << 12) | rem;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function writeFormat(modules: boolean[][], size: number, mask: number): void {
  const bits = formatInfoBits(mask);
  const bit = (i: number) => ((bits >> i) & 1) === 1;

  const topCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) modules[8]![topCols[i]!] = bit(14 - i);
  const leftRows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) modules[leftRows[i]!]![8] = bit(6 - i);

  for (let i = 0; i < 7; i++) modules[size - 1 - i]![8] = bit(14 - i);
  for (let i = 0; i < 8; i++) modules[8]![size - 8 + i] = bit(7 - i);
}

function writeVersion(modules: boolean[][], isFunc: boolean[][], size: number, version: number): void {
  const bits = versionInfoBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >> i) & 1) === 1;
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    modules[b]![a] = dark;
    isFunc[b]![a] = true;
    modules[a]![b] = dark;
    isFunc[a]![b] = true;
  }
}

function penalty(modules: boolean[][], size: number): number {
  let score = 0;

  // Правило 1: длинные полосы одного цвета (5+) и правило 3: узор 1011101 + 4 светлых
  const checkLine = (get: (i: number) => boolean) => {
    let runColor = get(0);
    let runLen = 1;
    let bits = runColor ? 1 : 0;
    for (let i = 1; i < size; i++) {
      const c = get(i);
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
      bits = ((bits << 1) | (c ? 1 : 0)) & 0x7ff;
      if (i >= 10 && (bits === 0b10111010000 || bits === 0b00001011101)) score += 40;
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  };

  for (let r = 0; r < size; r++) checkLine((c) => modules[r]![c]!);
  for (let c = 0; c < size; c++) checkLine((r) => modules[r]![c]!);

  // Правило 2: квадраты 2×2 одного цвета
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const v = modules[r]![c]!;
      if (v) dark++;
      if (r + 1 < size && c + 1 < size) {
        if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) score += 3;
      }
    }
  }

  // Правило 4: отклонение доли тёмных от 50%
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  score += k * 10;
  return score;
}

/**
 * Закодировать строку в матрицу QR (байтовый режим UTF-8, уровень M).
 * Возвращает `null`, если строка длиннее `QR_MAX_BYTES` (213 байт).
 */
export function encodeQr(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersion(bytes.length);
  if (!spec) return null;

  const size = 17 + 4 * spec.version;
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    isFunc[r]![c] = true;
  };

  // Три поисковых узора 7×7 с белой рамкой 1 модуль
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const outside = dr < 0 || dr > 6 || dc < 0 || dc > 6;
        const dark =
          !outside &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(top + dr, left + dc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Линии синхронизации
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Тёмный модуль (всегда 1)
  setFunc(4 * spec.version + 9, 8, true);

  // Выравнивающие узоры 5×5
  for (const r of spec.align) {
    for (const c of spec.align) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Резерв под информацию формата (перезапишется после выбора маски)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFunc(8, size - 8 + i, false);
  for (let i = 0; i < 7; i++) setFunc(size - 7 + i, 8, false);

  // Информация версии (для версий 7–10)
  if (spec.version >= 7) writeVersion(modules, isFunc, size, spec.version);

  // Укладка битов данных и коррекции ошибок змейкой справа налево
  const codewords = interleaveBlocks(buildDataCodewords(bytes, spec), spec);
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (isFunc[r]![c]) continue;
        const byteIdx = bitIdx >> 3;
        const bit = byteIdx < codewords.length ? ((codewords[byteIdx]! >> (7 - (bitIdx & 7))) & 1) === 1 : false;
        modules[r]![c] = bit;
        bitIdx++;
      }
    }
    upward = !upward;
  }

  // Подбор лучшей из 8 масок по минимальному штрафу
  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules: boolean[][] = modules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunc[r]![c] ? val : maskCondition(mask, r, c) ? !val : val)),
    );
    writeFormat(candidate, size, mask);
    const sc = penalty(candidate, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  void bestMask;
  return { version: spec.version, size, modules: bestModules };
}

/** Единый SVG-путь всех тёмных модулей с тихой зоной `quiet` (по стандарту — 4 модуля). */
export function qrSvgPath(qr: QrMatrix, quiet = 4): string {
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r]!;
    for (let c = 0; c < qr.size; c++) {
      if (row[c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return parts.join("");
}
