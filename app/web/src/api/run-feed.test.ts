import { afterEach, expect, test, vi } from "vitest";
import type { RunFeed } from "@sheberhana/shared";
import { getRunFeed } from "./run-feed.ts";
import { P, checkCases } from "./test-cases.ts";
import { mockApi } from "../test/helpers.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

const feed: RunFeed = {
  run_id: 7,
  items: [
    { kind: "start", at: "2026-11-20 10:00:00", title: "начал", text: "", count: 1 },
    {
      kind: "read",
      at: "2026-11-20 10:00:01",
      until: "2026-11-20 10:00:03",
      title: "прочитал 2 файла",
      text: "a.ts\nb.ts",
      tool: "Read",
      count: 2,
    },
    { kind: "end", at: "2026-11-20 10:05:00", title: "ok, код 0", text: "", count: 1 },
  ],
  truncated: false,
  bytes: 512,
};

checkCases([["getRunFeed", () => getRunFeed(1, 7), "GET", `${P}/runs/7/feed`, undefined, feed]]);

test("ответ не по схеме — ошибка", async () => {
  mockApi({ [`GET ${P}/runs/7/feed`]: { run_id: 7, items: [{ kind: "sleep" }], truncated: false, bytes: 0 } });
  await expect(getRunFeed(1, 7)).rejects.toThrow();
});
