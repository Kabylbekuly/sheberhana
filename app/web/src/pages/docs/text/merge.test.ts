import { describe, expect, test } from "vitest";
import { stripDocAnchors } from "@sheberhana/shared";
import { MERGE_CONFLICT_MARK, mergeDocs } from "./merge.ts";
import { splitDoc } from "./anchors.ts";

/** Каждый абзац каждой стороны (без якорей) есть в теле слияния. */
function expectNoLoss(body: string, ...sides: string[]) {
  const merged = stripDocAnchors(body);
  for (const side of sides) {
    for (const para of stripDocAnchors(side).split(/\n\s*\n/)) {
      if (para.trim() !== "") expect(merged).toContain(para.trim());
    }
  }
}

const base = "Альфа один два.\n\nБета три четыре.\n\nГамма пять шесть.\n";

describe("mergeDocs", () => {
  test("правки в разных абзацах сливаются", () => {
    const mine = "Альфа один два, мои.\n\nБета три четыре.\n\nГамма пять шесть.\n";
    const theirs = "Альфа один два.\n\nБета три четыре.\n\nГамма пять шесть, их.\n";
    const r = mergeDocs(base, mine, theirs);
    expect(r).toEqual({ body: "Альфа один два, мои.\n\nБета три четыре.\n\nГамма пять шесть, их.\n", clean: true });
    expectNoLoss(r.body, mine.replace("Гамма пять шесть.", ""), theirs.replace("Альфа один два.", ""));
  });

  test("новые абзацы с обеих сторон в разных местах", () => {
    const mine = "Начало.\n\n" + base;
    const theirs = base + "\nКонец.\n";
    const r = mergeDocs(base, mine, theirs);
    expect(r.clean).toBe(true);
    expect(r.body).toBe("Начало.\n\nАльфа один два.\n\nБета три четыре.\n\nГамма пять шесть.\n\nКонец.\n");
  });

  test("одинаковая правка не дублируется", () => {
    const edited = "Альфа один два.\n\nБета три четыре — поправлено.\n\nГамма пять шесть.\n\nНовый.\n";
    const r = mergeDocs(base, edited, edited.replace("Новый.\n", "Новый.\n\nЕщё их.\n"));
    expect(r.clean).toBe(true);
    expect(r.body).toBe("Альфа один два.\n\nБета три четыре — поправлено.\n\nГамма пять шесть.\n\nНовый.\n\nЕщё их.\n");
    expect(r.body.match(/поправлено/g)).toHaveLength(1);
    expect(r.body.match(/Новый/g)).toHaveLength(1);
  });

  test("конфликт одного абзаца: clean false, обе версии подряд с пометкой", () => {
    const mine = base.replace("Бета три четыре.", "Бета три четыре — моя версия.");
    const theirs = base.replace("Бета три четыре.", "Бета три четыре — их версия.");
    const r = mergeDocs(base, mine, theirs);
    expect(r.clean).toBe(false);
    expect(r.body).toBe(
      "Альфа один два.\n\nБета три четыре — моя версия.\n\n" +
        MERGE_CONFLICT_MARK +
        "\n\nБета три четыре — их версия.\n\nГамма пять шесть.\n",
    );
    expectNoLoss(r.body, mine, theirs);
  });

  test("удаление абзаца с одной стороны и правка другого с другой", () => {
    const mine = "Альфа один два.\n\nГамма пять шесть.\n";
    const theirs = "Альфа один два.\n\nБета три четыре.\n\nГамма пять шесть — правка.\n";
    const r = mergeDocs(base, mine, theirs);
    expect(r).toEqual({ body: "Альфа один два.\n\nГамма пять шесть — правка.\n", clean: true });
    expectNoLoss(r.body, mine.replace("Гамма пять шесть.", ""), theirs.replace("Бета три четыре.", ""));
    // и в обратную сторону
    const back = mergeDocs(base, theirs, mine);
    expect(back).toEqual({ body: "Альфа один два.\n\nГамма пять шесть — правка.\n", clean: true });
  });

  test("удаление абзаца с одной стороны и его правка с другой — правка остаётся", () => {
    const mine = "Альфа один два.\n\nГамма пять шесть.\n";
    const theirs = base.replace("Бета три четыре.", "Бета три четыре, дополнено.");
    const r = mergeDocs(base, mine, theirs);
    expect(r.clean).toBe(false);
    expect(r.body).toBe(`Альфа один два.\n\n${MERGE_CONFLICT_MARK}\n\nБета три четыре, дополнено.\n\nГамма пять шесть.\n`);
    expectNoLoss(r.body, mine, theirs);
    const back = mergeDocs(base, theirs, mine);
    expect(back.clean).toBe(false);
    expect(back.body).toBe("Альфа один два.\n\nБета три четыре, дополнено.\n\nГамма пять шесть.\n");
  });

  test("якоря обеих сторон сохраняются", () => {
    const b = "Альфа один два. <!--sheber:OLD-->\n\nБета три четыре.\n\nГамма пять шесть.\n";
    const mine = "Альфа один два. <!--sheber:OLD-->\n\nБета три четыре. <!--sheber:link-7-->\n\nГамма пять шесть.\n";
    const theirs = "Альфа один два, правка. <!--sheber:OLD-->\n\nБета три четыре.\n\nГамма пять шесть. <!--sheber:SPR-1-WEB-T-->\n";
    const r = mergeDocs(b, mine, theirs);
    expect(r.clean).toBe(true);
    expect(r.body).toBe(
      "Альфа один два, правка. <!--sheber:OLD-->\n\nБета три четыре. <!--sheber:link-7-->\n\nГамма пять шесть. <!--sheber:SPR-1-WEB-T-->\n",
    );
  });

  test("якоря в конфликте и при правке якорного абзаца остаются, снятый якорь уходит", () => {
    const b = "Бета три четыре. <!--sheber:A-->\n\nГамма. <!--sheber:GONE-->\n";
    const mine = "Бета три четыре, моё. <!--sheber:A--> <!--sheber:M-->\n\nГамма.\n";
    const theirs = "Бета три четыре, их. <!--sheber:A--> <!--sheber:T-->\n\nГамма. <!--sheber:GONE-->\n";
    const r = mergeDocs(b, mine, theirs);
    expect(r.clean).toBe(false);
    const keys = splitDoc(r.body).anchors.map((a) => a.key);
    expect(keys).toEqual(["A", "M", "T"]);
    expectNoLoss(r.body, mine, theirs);
  });

  test("абзац удалён с одной стороны, а другая поставила на нём якорь — абзац остаётся", () => {
    const mine = "Альфа один два.\n\nГамма пять шесть.\n";
    const theirs = base.replace("Бета три четыре.", "Бета три четыре. <!--sheber:link-4-->");
    const r = mergeDocs(base, mine, theirs);
    expect(r.clean).toBe(false);
    expect(splitDoc(r.body).anchors.map((a) => a.key)).toEqual(["link-4"]);
    expectNoLoss(r.body, theirs);
  });

  test("быстрые случаи: одна сторона без правок или обе одинаковы", () => {
    const mine = base + "\nЕщё.\n";
    expect(mergeDocs(base, mine, base)).toEqual({ body: mine, clean: true });
    expect(mergeDocs(base, base, mine)).toEqual({ body: mine, clean: true });
    expect(mergeDocs(base, mine, mine)).toEqual({ body: mine, clean: true });
  });
});
