import { describe, expect, it } from "vitest";
import { QR_MAX_BYTES, encodeQr, qrSvgPath, rsRemainder } from "./qr.ts";

// Проверка синдромов Рида-Соломона в GF(256) с многочленом 0x11d:
// многочлен (data || ec) должен обращаться в 0 в корнях α^0..α^(ecLen-1).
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
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function polyEval(coeffs: Uint8Array, x: number): number {
  let acc = 0;
  for (const c of coeffs) acc = gfMul(acc, x) ^ c;
  return acc;
}

describe("QR-кодировщик (байтовый режим, уровень M)", () => {
  it("остаток Рида-Соломона обнуляет все синдромы α^0..α^(ecLen-1)", () => {
    const data = new Uint8Array([0x40, 0xd2, 0x75, 0x47, 0x76, 0x17, 0x32, 0x06, 0x27, 0x26, 0x96, 0xc6, 0xc6, 0x96, 0x70, 0xec]);
    for (const ecLen of [10, 16, 18, 22, 24, 26]) {
      const ec = rsRemainder(data, ecLen);
      expect(ec).toHaveLength(ecLen);
      const codeword = new Uint8Array(data.length + ecLen);
      codeword.set(data);
      codeword.set(ec, data.length);
      for (let i = 0; i < ecLen; i++) {
        expect(polyEval(codeword, GF_EXP[i]!)).toBe(0);
      }
    }
  });

  it("подбирает минимальную версию 1..10 и возвращает null при превышении QR_MAX_BYTES", () => {
    expect(encodeQr("hello")).toMatchObject({ version: 1, size: 21 });
    expect(encodeQr("a".repeat(14))).toMatchObject({ version: 1, size: 21 });
    expect(encodeQr("a".repeat(15))).toMatchObject({ version: 2, size: 25 });
    expect(encodeQr("https://mac.tail12345.ts.net/pair/AbCdEfGhIjKlMnOpQrStUvWx")).toMatchObject({ version: 4, size: 33 });
    expect(encodeQr("x".repeat(150))).toMatchObject({ version: 8, size: 49 });
    expect(encodeQr("x".repeat(QR_MAX_BYTES))).toMatchObject({ version: 10, size: 57 });
    expect(encodeQr("x".repeat(QR_MAX_BYTES + 1))).toBeNull();
  });

  it("рисует поисковые узоры, линии синхронизации, тёмный модуль и корректный формат уровня M", () => {
    const qr = encodeQr("https://mac.tail12345.ts.net/pair/AbCdEfGhIjKlMnOpQrStUvWx")!;
    const { size, modules, version } = qr;

    // Поисковый узор 7×7 в трёх углах (центр 3×3 тёмный, кольцо вокруг него светлое, внешний обод тёмный)
    for (const [r0, c0] of [
      [0, 0],
      [0, size - 7],
      [size - 7, 0],
    ] as const) {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          const want = dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
          expect(modules[r0 + dr]![c0 + dc]).toBe(want);
        }
      }
    }

    // Линии синхронизации (строка 6 и столбец 6)
    for (let i = 8; i < size - 8; i++) {
      expect(modules[6]![i]).toBe(i % 2 === 0);
      expect(modules[i]![6]).toBe(i % 2 === 0);
    }

    // Тёмный модуль
    expect(modules[4 * version + 9]![8]).toBe(true);

    // Обе копии информации формата совпадают и проходят проверку BCH(15,5) для уровня M (00)
    const topCols = [0, 1, 2, 3, 4, 5, 7, 8];
    const leftRows = [7, 5, 4, 3, 2, 1, 0];
    let fmt1 = 0;
    for (const c of topCols) fmt1 = (fmt1 << 1) | (modules[8]![c] ? 1 : 0);
    for (const r of leftRows) fmt1 = (fmt1 << 1) | (modules[r]![8] ? 1 : 0);

    let fmt2 = 0;
    for (let i = 0; i < 7; i++) fmt2 = (fmt2 << 1) | (modules[size - 1 - i]![8] ? 1 : 0);
    for (let i = 0; i < 8; i++) fmt2 = (fmt2 << 1) | (modules[8]![size - 8 + i] ? 1 : 0);

    expect(fmt1).toBe(fmt2);
    const unmasked = fmt1 ^ 0x5412;
    // Старшие 2 бита — уровень M = 00
    expect((unmasked >> 13) & 0b11).toBe(0b00);
    // Остаток BCH(15,5) по многочлену 0x537 равен 0
    let rem = unmasked;
    for (let s = 14; s >= 10; s--) if (rem & (1 << s)) rem ^= 0x537 << (s - 10);
    expect(rem).toBe(0);
  });

  it("для версий ≥ 7 пишет обе копии информации версии с корректным BCH(18,6)", () => {
    const qr = encodeQr("x".repeat(130))!;
    expect(qr.version).toBeGreaterThanOrEqual(7);
    const { size, modules, version } = qr;
    let v1 = 0;
    let v2 = 0;
    for (let i = 17; i >= 0; i--) {
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      v1 = (v1 << 1) | (modules[b]![a] ? 1 : 0);
      v2 = (v2 << 1) | (modules[a]![b] ? 1 : 0);
    }
    expect(v1).toBe(v2);
    expect(v1 >> 12).toBe(version);
    let rem = v1;
    for (let s = 17; s >= 12; s--) if (rem & (1 << s)) rem ^= 0x1f25 << (s - 12);
    expect(rem).toBe(0);
  });

  it("qrSvgPath формирует команды M..h1v1h-1z с учётом тихой зоны", () => {
    const qr = encodeQr("sheberhana")!;
    const path = qrSvgPath(qr, 4);
    expect(path.startsWith("M4,4h1v1h-1z")).toBe(true);
    expect(path.length).toBeGreaterThan(100);
  });
});
