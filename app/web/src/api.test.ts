// Общий тест клиента (`api/client.ts`) и обёртки `api.ts`. Вызовы областей проверяются рядом с ними:
// `api/tasks.test.ts`, `api/kb.test.ts`, … — новый тест вызова пишут там, этот файл не правят.
import { afterEach, expect, test, vi } from "vitest";
import { ProjectSchema } from "@sheberhana/shared";
import * as api from "./api.ts";
import { ApiError, list, obj, request, requestEmpty, requestText, strings } from "./api/client.ts";
import { json, mockApi } from "./test/helpers.tsx";
import { project } from "./test/fixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("request: метод, адрес, тело JSON; ответ проверяется схемой", async () => {
  const { calls } = mockApi({ "PATCH /api/projects/1": project(), "GET /api/projects": [project()] });
  await expect(request(ProjectSchema, "PATCH", "/api/projects/1", { review: true })).resolves.toEqual(project());
  await expect(request(list(ProjectSchema), "GET", "/api/projects")).resolves.toEqual([project()]);
  expect(calls).toEqual([
    { method: "PATCH", url: "/api/projects/1", body: { review: true } },
    { method: "GET", url: "/api/projects", body: undefined },
  ]);
});

test("ответ 4xx — ApiError с сообщением и кодом из тела", async () => {
  mockApi({ "GET /api/projects/9": () => json({ error: "not_found", message: "Проект 9 не найден" }, 404) });
  const err = await request(ProjectSchema, "GET", "/api/projects/9").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toBeInstanceOf(api.ApiError);
  expect(err).toMatchObject({ status: 404, code: "not_found", message: "Проект 9 не найден" });
});

test("ошибка без JSON — «код ответа N»", async () => {
  mockApi({ "GET /api/projects": () => new Response("упал", { status: 502 }) });
  await expect(request(list(ProjectSchema), "GET", "/api/projects")).rejects.toMatchObject({
    status: 502,
    code: "http_502",
    message: "код ответа 502",
  });
});

test("ответ не по схеме — ошибка", async () => {
  mockApi({ "GET /api/projects/1": { id: "один" } });
  await expect(request(ProjectSchema, "GET", "/api/projects/1")).rejects.toThrow();
  mockApi({ "GET /api/projects": { id: 1 } });
  await expect(request(list(ProjectSchema), "GET", "/api/projects")).rejects.toThrow(/ожидался массив/);
  mockApi({ "GET /api/x": { lines: [1] } });
  await expect(request(obj<{ lines: string[] }>({ lines: strings }), "GET", "/api/x")).rejects.toThrow(/ожидалась строка/);
  mockApi({ "GET /api/x": "строка" });
  await expect(request(obj<{ lines: string[] }>({ lines: strings }), "GET", "/api/x")).rejects.toThrow(/ожидался объект/);
});

test("requestText — текст ответа; ошибка — ApiError", async () => {
  const { calls } = mockApi({
    "GET /api/log": () => new Response("строка 1\nстрока 2\n", { headers: { "Content-Type": "text/plain" } }),
    "GET /api/nope": () => json({ error: "not_found", message: "нет" }, 404),
  });
  await expect(requestText("/api/log")).resolves.toBe("строка 1\nстрока 2\n");
  expect(calls[0]).toMatchObject({ method: "GET", url: "/api/log" });
  await expect(requestText("/api/nope")).rejects.toMatchObject({ status: 404, code: "not_found" });
});

test("requestEmpty — ответ 204 без тела; ошибка — ApiError", async () => {
  const { calls } = mockApi({ "DELETE /api/x/1": () => new Response(null, { status: 204 }) });
  await expect(requestEmpty("DELETE", "/api/x/1")).resolves.toBeUndefined();
  expect(calls).toEqual([{ method: "DELETE", url: "/api/x/1", body: undefined }]);
  mockApi({ "DELETE /api/x/1": () => json({ error: "conflict", message: "нельзя" }, 409) });
  await expect(requestEmpty("DELETE", "/api/x/1")).rejects.toMatchObject({ status: 409, code: "conflict", message: "нельзя" });
});

test("неописанный запрос в mockApi — ошибка", async () => {
  mockApi({});
  await expect(api.listProjects()).rejects.toThrow(/неописанный запрос GET \/api\/projects/);
});

// --- обёртка `api.ts`: всё, что экспортируют файлы областей, видно через неё

/** Файлы областей: всё в `api/`, кроме общего клиента, сборки и тестов. */
const AREAS = Object.entries(
  import.meta.glob<Record<string, unknown>>(
    ["./api/*.ts", "!./api/*.test.ts", "!./api/test-cases.ts", "!./api/client.ts", "!./api/index.ts"],
    { eager: true },
  ),
);

test("api.ts — тонкая обёртка: вызовы всех областей видны через неё без её правки", () => {
  expect(AREAS.length).toBeGreaterThan(15);
  const wrapper = api as Record<string, unknown>;
  for (const [file, mod] of AREAS) {
    for (const [name, value] of Object.entries(mod)) expect(wrapper[name], `${file}: ${name}`).toBe(value);
  }
  expect(api.ME).toBe("owner");
});

test("ключи запросов: qk собран из ключей областей, имена не пересекаются", () => {
  const seen = new Map<string, string>();
  for (const [file, mod] of AREAS) {
    for (const [name, value] of Object.entries(mod)) {
      if (!name.endsWith("Keys")) continue;
      for (const [key, fn] of Object.entries(value as Record<string, unknown>)) {
        expect(seen.get(key), `ключ ${key}: ${file} и ${seen.get(key)}`).toBeUndefined();
        seen.set(key, file);
        expect((api.qk as Record<string, unknown>)[key], `${file}: ${key}`).toBe(fn);
      }
    }
  }
  expect([...seen.keys()].sort()).toEqual(Object.keys(api.qk).sort());
});
