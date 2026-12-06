import { afterEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { setLanguageForTests } from "@/i18n";
import { span, scheduleOf, scheduleText } from "./labels.ts";
import { CommandCode, leftText } from "../telegram/CommandCode.tsx";

afterEach(async () => {
  cleanup();
  await setLanguageForTests("ru");
});

test("English report labels keep spans and schedules readable", async () => {
  await setLanguageForTests("en");
  expect(span(2.5 * 3600)).toBe("2.5 h");
  expect(span(3 * 86400 + 4 * 3600)).toBe("3 d 4 h");
  expect(scheduleText(scheduleOf("0 9 * * *", ""))).toBe("every day at 09:00");
});

test("English Telegram command preserves the command and translates expiry", async () => {
  await setLanguageForTests("en");
  render(<CommandCode command="/link abc123" expires="2020-01-01 00:00:00" label="Group command" />);
  expect(screen.getByLabelText("Group command").textContent).toBe("/link abc123");
  expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  expect(screen.getByText("Code expired — get a new one")).toBeTruthy();
  expect(leftText(23 * 3600 + 59 * 60)).toBe("23 h 59 min");
});
