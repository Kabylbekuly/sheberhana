import { afterEach, describe, expect, it } from "vitest";
import { isValidElement } from "react";
import { language, pickLanguage, plural, setLanguageForTests, t, tNodes } from "./index.ts";
import { PARTS } from "./en/index.ts";
import { ago, duration, pct, tokens } from "../format.ts";

afterEach(async () => {
  await setLanguageForTests("ru");
});

describe("выбор языка", () => {
  it("?lang= главнее сохранённого, сохранённый — главнее браузера", () => {
    expect(pickLanguage({ query: "en", saved: "ru", browser: ["ru-RU"] })).toBe("en");
    expect(pickLanguage({ query: null, saved: "en", browser: ["ru-RU"] })).toBe("en");
    expect(pickLanguage({ query: "de", saved: "ru", browser: ["en-US"] })).toBe("ru");
  });

  it("по браузеру: кто читает по-русски (или по-казахски, по-украински…) — русский, остальным — английский", () => {
    expect(pickLanguage({ browser: ["en-US", "ru"] })).toBe("ru");
    expect(pickLanguage({ browser: ["kk-KZ"] })).toBe("ru");
    expect(pickLanguage({ browser: ["en-GB", "de"] })).toBe("en");
    expect(pickLanguage({ browser: ["rup"] })).toBe("en");
  });

  it("без сведений — русский", () => {
    expect(pickLanguage({})).toBe("ru");
  });
});

describe("t, tNodes, plural", () => {
  it("по-русски строка — сама себе перевод, подстановки работают", () => {
    expect(language()).toBe("ru");
    expect(t("Готово")).toBe("Готово");
    expect(t("{n} мин назад", { n: 5 })).toBe("5 мин назад");
    expect(t("нет {x}", {})).toBe("нет {x}");
  });

  it("по-английски — перевод, а непереведённая строка остаётся русской", async () => {
    await setLanguageForTests("en");
    expect(t("Готово")).toBe("Done");
    expect(t("{n} мин назад", { n: 5 })).toBe("5 min ago");
    expect(t("Строка, которой нет в словаре")).toBe("Строка, которой нет в словаре");
  });

  it("plural: три русские формы, две английские", async () => {
    expect([1, 2, 5, 11, 21, 112].map((n) => plural(n, "задача", "задачи", "задач"))).toEqual([
      "задача",
      "задачи",
      "задач",
      "задач",
      "задача",
      "задач",
    ]);
    await setLanguageForTests("en");
    expect([1, 2, 5].map((n) => plural(n, "задача", "задачи", "задач"))).toEqual(["task", "tasks", "tasks"]);
    expect(plural(3, "запуск", "запуска", "запусков")).toBe("запуска");
  });

  it("tNodes вставляет узлы на место {имя}", () => {
    const link = <a href="/x">ссылку</a>;
    const out = tNodes("Откройте {link} и войдите", { link });
    expect(out[0]).toBe("Откройте ");
    expect(isValidElement(out[1])).toBe(true);
    expect(out[2]).toBe(" и войдите");
  });

  it("контекст различает омонимы в t() и tNodes(), не меняя русский текст", async () => {
    expect(t("Вид")).toBe("Вид");
    expect(t("Вид", "topic")).toBe("Вид");
    expect(t("Вид", undefined, "topic")).toBe("Вид");
    expect(t("{n} мин назад", { n: 5 }, "other")).toBe("5 мин назад");

    await setLanguageForTests("en");
    expect(t("Вид")).toBe("View");
    expect(t("Вид", "topic")).toBe("Type");
    expect(t("Вид", undefined, "topic")).toBe("Type");
    // без перевода для этого контекста возвращается русская строка, а не чужой перевод без контекста
    expect(t("Вид", "unknown")).toBe("Вид");
    expect(t("Вид", undefined, "unknown")).toBe("Вид");
    expect(t("{n} мин назад", { n: 5 }, "unknown")).toBe("5 мин назад");
    expect(t("toString")).toBe("toString");

    const link = <a href="/x">ссылку</a>;
    expect(tNodes("Часть задачи {link}", { link })[0]).toBe("Part of task ");
    expect(tNodes("Часть задачи {link}", { link }, "unknown")[0]).toBe("Часть задачи ");

    // подстановки и tNodes с переведённым контекстом
    await setLanguageForTests("en", {
      "{n} видов": "{n} views",
      "{n} видов|topic": "{n} types",
      "Откройте {link}": "Open {link}",
      "Откройте {link}|modal": "Inspect {link}",
    });
    expect(t("{n} видов", { n: 3 })).toBe("3 views");
    expect(t("{n} видов", { n: 3 }, "topic")).toBe("3 types");
    expect(tNodes("Откройте {link}", { link })[0]).toBe("Open ");
    expect(tNodes("Откройте {link}", { link }, "modal")[0]).toBe("Inspect ");
  });
});

describe("format.ts по-английски", () => {
  it("время, длительность, токены, проценты", async () => {
    await setLanguageForTests("en");
    const now = new Date(2026, 11, 4, 12, 0, 0);
    expect(ago("2026-12-04 11:59", now)).toBe("just now");
    expect(ago("2026-12-04 11:40", now)).toBe("20 min ago");
    expect(ago("2026-12-04 09:00", now)).toBe("3 h ago");
    expect(duration(45)).toBe("45s");
    expect(duration(185)).toBe("3 min 05s");
    expect(tokens(1_200_000)).toBe("1.2M");
    expect(tokens(35_000)).toBe("35k");
    expect(pct(3.46)).toBe("3.5%");
    expect(pct(0.01)).toBe("<0.1%");
  });
});

describe("английский словарь", () => {
  const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it("в переводе те же подстановки {имя}, что и в русской строке; пустых переводов нет", () => {
    for (const [part, dict] of Object.entries(PARTS)) {
      for (const [ru, en] of Object.entries(dict)) {
        expect(en.trim(), `${part}: «${ru}»`).not.toBe("");
        expect(placeholders(en), `${part}: «${ru}» → «${en}»`).toEqual(placeholders(ru));
      }
    }
  });

  it("ключи с |: либо контекст (строка|контекст), либо три русские формы слова → одна-две английские", () => {
    for (const [part, dict] of Object.entries(PARTS)) {
      for (const [ru, en] of Object.entries(dict)) {
        if (!ru.includes("|")) continue;
        const forms = ru.split("|");
        if (forms.length === 2) {
          expect(forms[0]!.trim(), `${part}: «${ru}»`).not.toBe("");
          expect(forms[1], `${part}: «${ru}»`).toMatch(/^[a-z][a-z0-9_-]*$/);
          expect(en, `${part}: «${ru}» → «${en}»`).not.toContain("|");
        } else {
          expect(forms, `${part}: «${ru}»`).toHaveLength(3);
          expect(en.split("|").length, `${part}: «${ru}» → «${en}»`).toBeLessThanOrEqual(2);
        }
      }
    }
  });

  it("одна русская строка в разных файлах переводится одинаково", () => {
    const seen = new Map<string, { part: string; en: string }>();
    const conflicts: string[] = [];
    for (const [part, dict] of Object.entries(PARTS)) {
      for (const [ru, en] of Object.entries(dict)) {
        const prev = seen.get(ru);
        if (prev && prev.en !== en) conflicts.push(`«${ru}»: ${prev.part} → «${prev.en}», ${part} → «${en}»`);
        else if (!prev) seen.set(ru, { part, en });
      }
    }
    expect(conflicts).toEqual([]);
  });
});
