/**
 * Общая настройка тестов сайта:
 * - заглушки браузерных API, которых нет в jsdom, для Radix / cmdk / sonner
 *   (ставятся только если API нет, и прямым присваиванием, не vi.stubGlobal —
 *   поэтому vi.unstubAllGlobals() в тестах их не снимает; тест может подменить
 *   любую из них своей через vi.stubGlobal);
 * - общий asyncUtilTimeout (5 с вместо 1 с по умолчанию), чтобы findBy* и waitFor
 *   не падали по таймауту при параллельных прогонах под нагрузкой.
 * - язык сайта — русский, какой бы ни был язык у jsdom: тесты ищут русские подписи
 *   (английский включают в своём тесте через setLanguageForTests("en")).
 * Здесь нет afterEach: cleanup() тесты вызывают сами.
 */
import { configure } from "@testing-library/react";
import { setLanguageForTests } from "../i18n/index.ts";

configure({ asyncUtilTimeout: 5000 });
await setLanguageForTests("ru");

if (typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string): MediaQueryList => {
    const list = {
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
    return list as unknown as MediaQueryList;
  };
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

class IntersectionObserverStub {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds: readonly number[] = [0];
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = IntersectionObserverStub as unknown as typeof IntersectionObserver;
}

if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}

if (typeof Element.prototype.hasPointerCapture !== "function") {
  Element.prototype.hasPointerCapture = function hasPointerCapture() {
    return false;
  };
}
if (typeof Element.prototype.setPointerCapture !== "function") {
  Element.prototype.setPointerCapture = function setPointerCapture() {};
}
if (typeof Element.prototype.releasePointerCapture !== "function") {
  Element.prototype.releasePointerCapture = function releasePointerCapture() {};
}

if (typeof window.PointerEvent === "undefined") {
  class PointerEventStub extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    readonly width: number;
    readonly height: number;
    readonly pressure: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
      this.width = init.width ?? 1;
      this.height = init.height ?? 1;
      this.pressure = init.pressure ?? 0;
    }
  }
  window.PointerEvent = PointerEventStub as unknown as typeof PointerEvent;
}

if (typeof DOMRect !== "undefined" && typeof DOMRect.fromRect !== "function") {
  DOMRect.fromRect = (rect?: DOMRectInit) => new DOMRect(rect?.x, rect?.y, rect?.width, rect?.height);
}
