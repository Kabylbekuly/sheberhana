import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Disclosure } from "./disclosure.tsx";

afterEach(cleanup);

test("children mount only on first opening and keep their state when collapsed", async () => {
  const mount = vi.fn();
  function Child() {
    const [count, setCount] = useState(() => { mount(); return 0; });
    return <button onClick={() => setCount(count + 1)}>Count {count}</button>;
  }
  const user = userEvent.setup();
  render(<Disclosure title="Details" summary="Summary"><Child /></Disclosure>);
  const button = screen.getByRole("button", { name: "Details" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(button.getAttribute("aria-controls")!)).toBeTruthy();
  expect(mount).not.toHaveBeenCalled();
  expect(screen.getByText("Summary")).toBeTruthy();
  await user.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(mount).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Count 0" }));
  await user.click(button);
  expect(screen.queryByRole("button", { name: "Count 1" })).toBeNull();
  await user.click(button);
  expect(screen.getByRole("button", { name: "Count 1" })).toBeTruthy();
  expect(mount).toHaveBeenCalledTimes(1);
});

test("defaultOpen mounts immediately; keyboard toggles and each panel has its own id", async () => {
  render(<><Disclosure title="First" defaultOpen>Content</Disclosure><Disclosure title="Second">Other</Disclosure></>);
  const first = screen.getByRole("button", { name: "First" });
  expect(first.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Content")).toBeTruthy();
  expect(first.getAttribute("aria-controls")).not.toBe(screen.getByRole("button", { name: "Second" }).getAttribute("aria-controls"));
  first.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(first.getAttribute("aria-expanded")).toBe("false");
});
