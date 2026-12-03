import { expect, test } from "vitest";
import { getConfig } from "@testing-library/react";

test("общая настройка задаёт asyncUtilTimeout 5000 мс для findBy* и waitFor", () => {
  expect(getConfig().asyncUtilTimeout).toBe(5000);
});
