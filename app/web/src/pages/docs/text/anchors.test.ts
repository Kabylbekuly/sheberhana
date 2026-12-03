import { describe, expect, test } from "vitest";
import { stripDocAnchors } from "@sheberhana/shared";
import {
  addAnchor,
  carryAnchors,
  joinDoc,
  paragraphAt,
  paragraphs,
  resolvePending,
  selectionParas,
  splitDoc,
} from "./anchors.ts";

describe("paragraphs", () => {
  test("блоки непустых строк между пустыми и пробельными строками", () => {
    const text = "раз\nдва\n\n  \nтри\n\n\nчетыре";
    expect(paragraphs(text).map((p) => text.slice(p.start, p.end))).toEqual(["раз\nдва", "три", "четыре"]);
  });

  test("пустой и пробельный текст — без абзацев", () => {
    expect(paragraphs("")).toEqual([]);
    expect(paragraphs("\n \n\t\n")).toEqual([]);
  });

  test("перевод строки в конце не входит в абзац", () => {
    expect(paragraphs("a\n")).toEqual([{ start: 0, end: 1 }]);
  });
});

describe("splitDoc / joinDoc", () => {
  const body = "Первый абзац <!--sheber:SPR-1-WEB-A-->\n\nВторой\nабзац <!--sheber:link-3--> <!--sheber:SPR-2-WEB-B-->\n\nТретий\n";

  test("видимый текст без якорей и номера абзацев", () => {
    const { text, anchors } = splitDoc(body);
    expect(text).toBe("Первый абзац\n\nВторой\nабзац\n\nТретий\n");
    expect(text).toBe(stripDocAnchors(body));
    expect(anchors).toEqual([
      { key: "SPR-1-WEB-A", para: 0 },
      { key: "link-3", para: 1 },
      { key: "SPR-2-WEB-B", para: 1 },
    ]);
  });

  test("круговое split/join для тела, записанного joinDoc", () => {
    expect(joinDoc(splitDoc(body).text, splitDoc(body).anchors)).toBe(body);
    const written = joinDoc("a  \n\nb\t\n\nc", [
      { key: "K-1", para: 0 },
      { key: "K-2", para: 2 },
      { key: "K-3", para: 0 },
    ]);
    expect(written).toBe("a <!--sheber:K-1--> <!--sheber:K-3-->  \n\nb\t\n\nc <!--sheber:K-2-->");
    const s = splitDoc(written);
    expect(s.text).toBe("a  \n\nb\t\n\nc");
    expect(joinDoc(s.text, s.anchors)).toBe(written);
  });

  test("абзац с двумя якорями", () => {
    const b = joinDoc("один\n\nдва", [
      { key: "A", para: 1 },
      { key: "B", para: 1 },
    ]);
    expect(b).toBe("один\n\nдва <!--sheber:A--> <!--sheber:B-->");
    expect(splitDoc(b).anchors).toEqual([
      { key: "A", para: 1 },
      { key: "B", para: 1 },
    ]);
  });

  test("прочие комментарии и битые якоря остаются текстом", () => {
    const b = "x <!-- note --> <!--sheber:bad key--> <!--sheber:OK-->";
    const s = splitDoc(b);
    expect(s.text).toBe("x <!-- note --> <!--sheber:bad key-->");
    expect(s.anchors).toEqual([{ key: "OK", para: 0 }]);
  });

  test("якорь на отдельной строке после пустой — к абзацу сверху", () => {
    const s = splitDoc("abc\n\n<!--sheber:K-->");
    expect(s).toEqual({ text: "abc\n\n", anchors: [{ key: "K", para: 0 }] });
  });

  test("номер за пределами текста — к последнему абзацу; некорректный ключ пропускается; без абзацев — в конец", () => {
    expect(joinDoc("a\n\nb", [{ key: "K", para: 9 }])).toBe("a\n\nb <!--sheber:K-->");
    expect(joinDoc("a", [{ key: "x-->y", para: 0 }])).toBe("a");
    const empty = joinDoc("", [{ key: "K", para: 0 }]);
    expect(empty).toBe("<!--sheber:K-->");
    expect(joinDoc(splitDoc(empty).text, splitDoc(empty).anchors)).toBe(empty);
  });
});

describe("paragraphAt", () => {
  const text = "\nаб\nвг\n\n\nде"; // абзац 0: 1..6, абзац 1: 9..11
  test("курсор на границах абзацев", () => {
    expect(paragraphAt(text, 0)).toBeNull(); // выше первого
    expect(paragraphAt(text, 1)).toBe(0); // начало
    expect(paragraphAt(text, 6)).toBe(0); // конец
    expect(paragraphAt(text, 7)).toBe(0); // пустая строка — ближайший сверху
    expect(paragraphAt(text, 8)).toBe(0);
    expect(paragraphAt(text, 9)).toBe(1); // начало второго
    expect(paragraphAt(text, 11)).toBe(1); // конец текста
  });
  test("пустой текст", () => {
    expect(paragraphAt("", 0)).toBeNull();
  });
});

describe("selectionParas", () => {
  const text = "один\n\nдва\n\nтри\n\nчетыре";
  test("выделение через три абзаца", () => {
    const start = text.indexOf("дин");
    const end = text.indexOf("ри") + 1;
    expect(selectionParas(text, start, end)).toEqual({ paras: [0, 1, 2], excerpt: "один\n\nдва\n\nтри" });
    expect(selectionParas(text, end, start).paras).toEqual([0, 1, 2]);
  });
  test("выделение, начатое в конце абзаца, его не задевает", () => {
    expect(selectionParas(text, 4, 8).paras).toEqual([1]);
  });
  test("без выделения — абзац под курсором; выше всех — пусто", () => {
    expect(selectionParas(text, 7, 7)).toEqual({ paras: [1], excerpt: "два" });
    expect(selectionParas("\n\nx", 0, 1)).toEqual({ paras: [], excerpt: "" });
  });
});

describe("carryAnchors", () => {
  const prev = "Вступление про проект.\n\nСделать вход по QR коду с телефона.\n\nЗаключение.";
  const anchors = [{ key: "SPR-9-WEB-QR", para: 1 }];

  test("правка внутри якорного абзаца", () => {
    const next = "Вступление про проект.\n\nСделать вход по QR коду с телефона и планшета.\n\nЗаключение.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 1 }]);
  });

  test("переписанный абзац на том же месте держит якорь", () => {
    const next = "Вступление про проект.\n\nСовсем другие слова.\n\nЗаключение.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 1 }]);
  });

  test("вставка абзаца выше не уводит якорь на новый абзац", () => {
    const next = "Вступление про проект.\n\nНовый абзац.\n\nСделать вход по QR коду с телефона.\n\nЗаключение.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 2 }]);
  });

  test("вставка абзаца выше вместе с правкой якорного — по похожести", () => {
    const next = "Вступление про проект.\n\nНовый абзац.\n\nСделать вход по QR коду с телефона, быстро.\n\nЗаключение.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 2 }]);
  });

  test("вставка в самое начало", () => {
    const next = "Заголовок\n\n" + prev;
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 2 }]);
  });

  test("удаление абзаца целиком — якорь пропадает, остальные сдвигаются", () => {
    const next = "Вступление про проект.\n\nЗаключение.";
    const all = [...anchors, { key: "END", para: 2 }];
    expect(carryAnchors(prev, next, all)).toEqual([{ key: "END", para: 1 }]);
  });

  test("перенос абзаца целиком ниже — якорь едет с ним", () => {
    const next = "Вступление про проект.\n\nЗаключение.\n\nСделать вход по QR коду с телефона.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 2 }]);
  });

  test("перенос абзаца целиком выше", () => {
    const next = "Сделать вход по QR коду с телефона.\n\nВступление про проект.\n\nЗаключение.";
    expect(carryAnchors(prev, next, anchors)).toEqual([{ key: "SPR-9-WEB-QR", para: 0 }]);
  });

  test("номер вне текста отбрасывается", () => {
    expect(carryAnchors(prev, prev, [{ key: "X", para: 7 }])).toEqual([]);
  });
});

describe("addAnchor / resolvePending", () => {
  test("addAnchor без дублей; тот же ключ переезжает", () => {
    const a = addAnchor([{ key: "A", para: 2 }], "B", 0);
    expect(a).toEqual([
      { key: "B", para: 0 },
      { key: "A", para: 2 },
    ]);
    expect(addAnchor(a, "B", 0)).toEqual(a);
    expect(addAnchor(a, "B", 3)).toEqual([
      { key: "A", para: 2 },
      { key: "B", para: 3 },
    ]);
  });

  test("link-<id> → ID задачи, когда у связи есть task_id", () => {
    const anchors = [
      { key: "link-1", para: 0 },
      { key: "link-2", para: 1 },
      { key: "SPR-5-WEB-X", para: 2 },
    ];
    const links = [
      { id: 1, task_id: "SPR-5-WEB-Y" },
      { id: 2, task_id: null },
    ];
    expect(resolvePending(anchors, links)).toEqual([
      { key: "SPR-5-WEB-Y", para: 0 },
      { key: "link-2", para: 1 },
      { key: "SPR-5-WEB-X", para: 2 },
    ]);
  });

  test("без замен — тот же массив; совпавший ID у абзаца не дублируется", () => {
    const anchors = [{ key: "link-1", para: 0 }];
    expect(resolvePending(anchors, [{ id: 1, task_id: null }])).toBe(anchors);
    const dup = [
      { key: "T-1", para: 0 },
      { key: "link-1", para: 0 },
    ];
    expect(resolvePending(dup, [{ id: 1, task_id: "T-1" }])).toEqual([{ key: "T-1", para: 0 }]);
  });
});
