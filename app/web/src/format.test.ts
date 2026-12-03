import { expect, test } from "vitest";
import { STATUS_LABEL, ago, areaHue, duration, money, pct, tokens } from "./format.ts";

test("pct", () => {
  expect(pct(0.42)).toBe("0,4%");
  expect(pct(12.3)).toBe("12%");
  expect(pct(3.46)).toBe("3,5%");
  expect(pct(66)).toBe("66%");
  expect(pct(100)).toBe("100%");
  expect(pct(0)).toBe("0%");
  expect(pct(0.01)).toBe("<0,1%");
});

test("money", () => {
  expect(money(0.274)).toBe("$0.27");
  expect(money(0)).toBe("$0.00");
  expect(money(12.5)).toBe("$12.50");
});

test("tokens — как tok в board.py", () => {
  expect(tokens(0)).toBe("0");
  expect(tokens(812)).toBe("812");
  expect(tokens(1000)).toBe("1 тыс.");
  expect(tokens(35_400)).toBe("35 тыс.");
  expect(tokens(1_000_000)).toBe("1.0 млн");
  // середина — к чётному, как f"{x:.1f}" / f"{x:.0f}" в Python
  expect(tokens(1_250_000)).toBe("1.2 млн");
  expect(tokens(1_750_000)).toBe("1.8 млн");
  expect(tokens(1_350_000)).toBe("1.4 млн");
  expect(tokens(2500)).toBe("2 тыс.");
  expect(tokens(3500)).toBe("4 тыс.");
  expect(tokens(3501)).toBe("4 тыс.");
});

test("ago — как в board.py", () => {
  const now = new Date(2026, 10, 25, 12, 0);
  expect(ago("2026-11-25 12:00", now)).toBe("только что");
  expect(ago("2026-11-25 11:59", now)).toBe("только что");
  expect(ago("2026-11-25 11:55", now)).toBe("5 мин назад");
  expect(ago("2026-11-25 09:00", now)).toBe("3 ч назад");
  expect(ago("2026-11-22 12:00", now)).toBe("3 дн назад");
  expect(ago("2026-11-25 12:30", now)).toBe("только что");
  expect(ago("вчера", now)).toBe("вчера");
});

test("duration", () => {
  expect(duration(0)).toBe("0 с");
  expect(duration(45)).toBe("45 с");
  expect(duration(185)).toBe("3 мин 05 с");
  expect(duration(3720)).toBe("1 ч 02 мин");
});

test("areaHue — известные и запасной вариант", () => {
  expect(areaHue("WEB")).toBe(205);
  expect(areaHue("API")).toBe(262);
  // sum(map(ord, "SERVER")) % 360 в Python
  const sum = [..."SERVER"].reduce((a, c) => a + c.charCodeAt(0), 0);
  expect(areaHue("SERVER")).toBe(sum % 360);
});

test("STATUS_LABEL", () => {
  expect(STATUS_LABEL).toEqual({
    draft: "Черновики",
    new: "Новые",
    work: "В работе",
    review: "На проверке",
    hold: "На паузе",
    done: "Готово",
    old: "Архив",
  });
});
