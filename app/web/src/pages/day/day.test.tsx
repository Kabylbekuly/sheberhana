import { afterEach, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { DayRedirect } from "./DayRedirect.tsx";

afterEach(cleanup);

function Where() {
  const loc = useLocation();
  return <p data-testid="where">{loc.pathname + loc.search}</p>;
}

function at(url: string) {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/p/:pid/day" element={<DayRedirect />} />
        <Route path="/p/:pid/day/:date" element={<DayRedirect />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.getByTestId("where").textContent;
}

test("«День» проекта перенаправляет в «Сегодня» с фильтром проекта", () => {
  expect(at("/p/3/day")).toBe("/today?project=3");
});

test("«День» проекта за дату — «Сегодня» за ту же дату с фильтром проекта", () => {
  expect(at("/p/3/day/2026-11-24")).toBe("/today/2026-11-24?project=3");
});

test("битый номер проекта — «Сегодня» без фильтра", () => {
  expect(at("/p/x/day")).toBe("/today");
});
