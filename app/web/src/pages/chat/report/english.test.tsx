import { afterEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { setLanguageForTests } from "@/i18n";
import { Headline, People } from "./Sections.tsx";
import { span, scheduleOf, scheduleText } from "./labels.ts";
import { roomMetrics } from "./fixtures.ts";
import { CommandCode, leftText } from "../telegram/CommandCode.tsx";

afterEach(async () => {
  cleanup();
  await setLanguageForTests("ru");
});

test("English report keeps metric values and stable people table identifiers", async () => {
  await setLanguageForTests("en");
  const metrics = roomMetrics();
  const { container } = render(<><Headline m={metrics} /><People m={metrics} /></>);
  expect(screen.getByText("Cases opened")).toBeTruthy();
  expect(screen.getByText("People and agents")).toBeTruthy();
  expect(container.querySelector("[data-stat=median] [data-slot=value]")?.textContent).toBe("4 h");
  expect(container.querySelector("[data-stat=median] [data-slot=delta]")?.textContent).toBe("↓ −1 h vs. previous");
  expect(container.querySelector("[data-part=people-humans]")).not.toBeNull();
  expect(container.querySelector("[data-part=people-agents]")).not.toBeNull();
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
