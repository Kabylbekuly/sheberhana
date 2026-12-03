import { expect, test } from "vitest";
import { objectSwitch, sameSectionIn } from "./switch.ts";

test("objectSwitch: страницы объектов — список соседей, служебные адреса и списки — нет", () => {
  expect(objectSwitch("/p/3/chats/2")).toEqual({ kind: "chats", pid: 3, current: "2" });
  expect(objectSwitch("/p/1/tasks/SPR-1-WEB-A")).toEqual({ kind: "tasks", pid: 1, current: "SPR-1-WEB-A" });
  expect(objectSwitch("/p/1/orchestras/5")).toEqual({ kind: "orchestras", pid: 1, current: "5" });
  expect(objectSwitch("/agents/7")).toEqual({ kind: "agents", pid: null, current: "7" });
  expect(objectSwitch("/p/1/tasks/new")).toBeNull();
  expect(objectSwitch("/p/1/kb/trash")).toBeNull();
  expect(objectSwitch("/p/1/chats")).toBeNull();
  expect(objectSwitch("/p/1/orchestras/5/summary")).toBeNull();
  expect(objectSwitch("/usage")).toBeNull();
});

test("sameSectionIn: тот же раздел в другом проекте, с объекта — на список, с задачи — на доску", () => {
  expect(sameSectionIn("/p/3/chats/2", 4)).toBe("/p/4/chats");
  expect(sameSectionIn("/p/3/tasks/SPR-1-WEB-A", 4)).toBe("/p/4");
  expect(sameSectionIn("/p/3", 4)).toBe("/p/4");
  expect(sameSectionIn("/p/3/overview", 4)).toBe("/p/4/overview");
  expect(sameSectionIn("/projects/3/edit", 4)).toBe("/projects/4/edit");
});
