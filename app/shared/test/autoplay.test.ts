import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoplayStateSchema, AutoplayUpdateSchema } from "../src/autoplay.ts";

const upd = (v: unknown) => AutoplayUpdateSchema.safeParse(v).success;
const st = (v: unknown) => AutoplayStateSchema.safeParse(v).success;

test("AutoplayUpdate: включение без срока, выключение", () => {
  assert.equal(upd({ enabled: true }), true);
  assert.equal(upd({ enabled: false }), true);
  assert.equal(upd({ enabled: "yes" }), false);
  assert.equal(upd({}), false);
});

test("AutoplayUpdate: until с Z, смещениями и evening", () => {
  assert.equal(upd({ enabled: true, until: "2026-12-10T22:00:00Z" }), true);
  assert.equal(upd({ enabled: true, until: "2026-12-10T22:00:00+05:00" }), true);
  assert.equal(upd({ enabled: true, until: "2026-12-10T22:00-03:30" }), true);
  assert.equal(upd({ enabled: true, until: "2026-12-10T22:00:00.123Z" }), true);
  assert.equal(upd({ enabled: true, until: "evening" }), true);
});

test("AutoplayUpdate: голое время, дата без пояса и невозможные даты отклоняются", () => {
  for (const until of ["22:00", "2026-12-10T22:00:00", "2026-12-10 22:00:00Z", "Evening", "", "2026-02-30T10:00:00Z", "2026-13-01T10:00:00Z", "2026-12-10T24:00:00Z", "2026-12-10T10:60:00Z", "2026-12-10T10:00:00+24:00", "2027-02-29T10:00:00Z"]) {
    assert.equal(upd({ enabled: true, until }), false, until);
  }
  assert.equal(upd({ enabled: true, until: "2028-02-29T10:00:00Z" }), true, "високосный день");
  assert.equal(upd({ enabled: true, until: 123 }), false);
});

test("AutoplayUpdate: until при enabled:false невалидно", () => {
  const r = AutoplayUpdateSchema.safeParse({ enabled: false, until: "evening" });
  assert.equal(r.success, false);
  assert.equal(upd({ enabled: false, until: "2026-12-10T22:00:00Z" }), false);
});

test("AutoplayState: ISO UTC либо null", () => {
  assert.equal(st({ enabled: true, until: "2026-12-10T17:00:00.000Z" }), true);
  assert.equal(st({ enabled: false, until: null }), true);
  assert.equal(st({ enabled: true, until: "2026-12-10T22:00:00+05:00" }), false);
  assert.equal(st({ enabled: true, until: "evening" }), false);
  assert.equal(st({ enabled: true }), false);
});
