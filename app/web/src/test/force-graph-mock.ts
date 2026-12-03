/**
 * Заглушка библиотеки `force-graph` для тестов: в jsdom нет Canvas.
 * Подключение в тесте:
 *   vi.mock("force-graph", async () => ({ default: (await import("../../test/force-graph-mock.ts")).FakeForceGraph }));
 * Заглушка запоминает все вызовы: свойства (`prop`), обработчики (их можно вызвать самому — как будто
 * кликнули по узлу), настройки сил (`force`). Рисование проверяется через `fakeCtx()`.
 */

/** Сила d3: запоминает последние `strength` и `distance`. */
export interface FakeForce {
  values: Record<string, unknown>;
  strength: (v: unknown) => FakeForce;
  distance: (v: unknown) => FakeForce;
}

function fakeForce(): FakeForce {
  const f: FakeForce = {
    values: {},
    strength(v) {
      f.values.strength = v;
      return f;
    },
    distance(v) {
      f.values.distance = v;
      return f;
    },
  };
  return f;
}

export interface FakeCall {
  name: string;
  args: unknown[];
}

type Any = any;

export class FakeForceGraph {
  /** Все созданные графы по порядку. */
  static instances: FakeForceGraph[] = [];
  /** Следующие графы не создаются (как в браузере без Canvas). */
  static broken = false;
  static reset(): void {
    FakeForceGraph.instances = [];
    FakeForceGraph.broken = false;
  }
  /** Последний созданный и не уничтоженный граф. */
  static last(): FakeForceGraph {
    const fg = FakeForceGraph.instances.at(-1);
    if (!fg) throw new Error("force-graph не создавался");
    return fg;
  }

  readonly element: HTMLElement;
  readonly values = new Map<string, unknown>([
    ["zoom", 1],
    ["width", 800],
    ["height", 520],
  ]);
  readonly calls: FakeCall[] = [];
  readonly forces = new Map<string, Any>([
    ["charge", fakeForce()],
    ["link", fakeForce()],
  ]);
  destroyed = false;

  constructor(element: HTMLElement) {
    if (FakeForceGraph.broken) throw new TypeError("нет Canvas");
    this.element = element;
    FakeForceGraph.instances.push(this);
    const own = new Set<PropertyKey>(["element", "values", "calls", "forces", "destroyed", "prop", "called", "force"]);
    const proxy: FakeForceGraph = new Proxy(this, {
      get: (target, name, receiver) => {
        if (typeof name !== "string" || own.has(name)) return Reflect.get(target, name, receiver);
        if (name === "_destructor") {
          return () => {
            target.calls.push({ name, args: [] });
            target.destroyed = true;
          };
        }
        if (name === "d3Force") {
          return (force: string, fn?: unknown) => {
            if (fn === undefined) return target.forces.get(force);
            target.calls.push({ name, args: [force, fn] });
            target.forces.set(force, fn);
            return proxy;
          };
        }
        if (name === "getGraphBbox") {
          // как в библиотеке: рамка по местам узлов; до укладки мест нет — выходит NaN
          return () => {
            const nodes = (target.values.get("graphData") as { nodes?: Any[] } | undefined)?.nodes ?? [];
            if (nodes.length === 0) return null;
            const xs = nodes.flatMap((n) => [n.x - n.r, n.x + n.r]);
            const ys = nodes.flatMap((n) => [n.y - n.r, n.y + n.r]);
            return { x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)] };
          };
        }
        return (...args: unknown[]) => {
          if (args.length === 0 && target.values.has(name)) return target.values.get(name);
          target.calls.push({ name, args });
          if (args.length > 0) target.values.set(name, args[0]);
          return proxy;
        };
      },
    });
    return proxy;
  }

  /** Последнее значение свойства или обработчик (`prop("onNodeClick")`). */
  prop<T = Any>(name: string): T {
    return this.values.get(name) as T;
  }

  /** Вызовы метода по имени. */
  called(name: string): FakeCall[] {
    return this.calls.filter((c) => c.name === name);
  }

  /** Сила по имени: `charge`, `link`, `center`. */
  force<T = Any>(name: string): T {
    return this.forces.get(name) as T;
  }
}

/** Детерминированный генератор (mulberry32): числа в [0, 1) — для случайных графов в тестах. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CtxOp {
  op: string;
  args: unknown[];
  /** `globalAlpha` в момент вызова. */
  alpha: number;
  fillStyle: unknown;
  strokeStyle: unknown;
}

/** Контекст Canvas, который только записывает вызовы. */
export function fakeCtx(): { ctx: CanvasRenderingContext2D; ops: CtxOp[] } {
  const ops: CtxOp[] = [];
  const state: Record<string, unknown> = { globalAlpha: 1, fillStyle: "", strokeStyle: "" };
  const stack: Record<string, unknown>[] = [];
  const ctx = new Proxy(state, {
    get: (target, name) => {
      if (typeof name !== "string") return undefined;
      if (name in target) return target[name];
      return (...args: unknown[]) => {
        if (name === "save") stack.push({ ...target });
        if (name === "restore") Object.assign(target, stack.pop() ?? {});
        ops.push({
          op: name,
          args,
          alpha: target.globalAlpha as number,
          fillStyle: target.fillStyle,
          strokeStyle: target.strokeStyle,
        });
      };
    },
    set: (target, name, value) => {
      if (typeof name === "string") target[name] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}
