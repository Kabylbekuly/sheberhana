import { afterEach, expect, test, vi } from "vitest";
import type { AutoplayState } from "@sheberhana/shared";
import { autoplayKeys, getAutoplay, setAutoplay } from "./autoplay.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const until: AutoplayState = { enabled: true, until: "2026-12-10T17:00:00.000Z" };
const forever: AutoplayState = { enabled: true, until: null };
const off: AutoplayState = { enabled: false, until: null };

checkCases([
  ["getAutoplay", () => getAutoplay(1), "GET", `${P}/autoplay`, undefined, until],
  ["setAutoplay до срока", () => setAutoplay(1, { enabled: true, until: "2026-12-10T22:00:00+05:00" }), "PUT", `${P}/autoplay`, { enabled: true, until: "2026-12-10T22:00:00+05:00" }, until],
  ["setAutoplay evening", () => setAutoplay(1, { enabled: true, until: "evening" }), "PUT", `${P}/autoplay`, { enabled: true, until: "evening" }, until],
  ["setAutoplay бессрочно", () => setAutoplay(1, { enabled: true }), "PUT", `${P}/autoplay`, { enabled: true }, forever],
  ["setAutoplay выключить", () => setAutoplay(1, { enabled: false }), "PUT", `${P}/autoplay`, { enabled: false }, off],
]);

test("ответ не по схеме (срок не в UTC) отклоняется", async () => {
  mockApi({ [`PUT ${P}/autoplay`]: { enabled: true, until: "2026-12-10T22:00:00+05:00" } });
  await expect(setAutoplay(1, { enabled: true })).rejects.toThrow();
});

test("ключ состояния свой и зависит от проекта", () => {
  expect(autoplayKeys.autoplay(1)).toEqual(["autoplay", 1]);
  expect(autoplayKeys.autoplay(2)).not.toEqual(autoplayKeys.autoplay(1));
});
