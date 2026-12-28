/**
 * What fingers on the picture mean. A pure state machine: it takes touches (in screen pixels, with a time in ms) and
 * returns what to do. It never says "button down" on its own: a tap or a long press is one whole click, so a gesture
 * that is cut off can't leave a mouse button pressed.
 */

export const TAP_SLOP = 8;
export const TAP_MS = 450;
export const LONG_PRESS_MS = 500;
export const DOUBLE_MS = 300;
export const DOUBLE_SLOP = 24;
/** Only movement this recent counts towards the speed a drag ends with. */
const SPEED_WINDOW_MS = 100;

type Point = { x: number; y: number };
type Sample = Point & { t: number };

export type Touch =
  /** `catching`: this touch stopped a picture still moving, so lifting it again clicks nothing. */
  | { type: "down"; id: number; x: number; y: number; t: number; catching?: boolean }
  | { type: "move"; id: number; x: number; y: number; t: number }
  | { type: "up"; id: number; x: number; y: number; t: number }
  /** The long press time passed. */
  | { type: "hold"; t: number }
  | { type: "cancel" };

export type Action =
  | { type: "tap"; x: number; y: number; clicks: 1 | 2 }
  | { type: "longPress"; x: number; y: number }
  /** One finger moved; `from` is where it first touched. */
  | { type: "drag"; dx: number; dy: number; from: Point }
  | { type: "fling"; vx: number; vy: number; from: Point }
  /** Two fingers: `factor` is how much farther apart they got, `at` the point between them, `dx`/`dy` how far it moved. */
  | { type: "pinch"; factor: number; at: Point; dx: number; dy: number }
  /** Two fingers tapped twice. */
  | { type: "fit" };

export type GestureState = {
  mode: "idle" | "press" | "drag" | "pinch" | "spent";
  fingers: ReadonlyMap<number, Point>;
  start: Sample;
  samples: readonly Sample[];
  /** Two fingers: where they began, and whether they have moved enough to mean something. */
  pinch: { gap: number; middle: Point; moved: boolean; t: number } | null;
  catching: boolean;
  lastTap: Sample | null;
  lastPairTap: number | null;
};

export const NO_GESTURE: GestureState = {
  mode: "idle",
  fingers: new Map(),
  start: { x: 0, y: 0, t: 0 },
  samples: [],
  pinch: null,
  catching: false,
  lastTap: null,
  lastPairTap: null,
};

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function pair(fingers: ReadonlyMap<number, Point>): { gap: number; middle: Point } {
  const [a = { x: 0, y: 0 }, b = a] = [...fingers.values()];
  return { gap: distance(a, b), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

function speed(samples: readonly Sample[], now: number): Point {
  const recent = samples.filter((s) => now - s.t <= SPEED_WINDOW_MS);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.t <= first.t) return { x: 0, y: 0 };
  return { x: (last.x - first.x) / (last.t - first.t), y: (last.y - first.y) / (last.t - first.t) };
}

export function gesture(state: GestureState, e: Touch): [GestureState, Action[]] {
  if (e.type === "cancel") return [{ ...NO_GESTURE }, []];
  if (e.type === "hold") {
    if (state.mode !== "press" || state.catching || e.t - state.start.t < LONG_PRESS_MS) return [state, []];
    return [{ ...state, mode: "spent", lastTap: null }, [{ type: "longPress", x: state.start.x, y: state.start.y }]];
  }
  const at = { x: e.x, y: e.y };
  if (e.type === "down") {
    if (state.fingers.size >= 2) return [state, []];
    const fingers = new Map(state.fingers).set(e.id, at);
    if (fingers.size === 1) {
      const start = { ...at, t: e.t };
      return [{ ...state, mode: "press", fingers, start, samples: [start], pinch: null, catching: e.catching === true }, []];
    }
    // A second finger: whatever the first one was doing, it is no tap any more.
    return [{ ...state, mode: "pinch", fingers, lastTap: null, pinch: { ...pair(fingers), moved: false, t: e.t } }, []];
  }
  const before = state.fingers.get(e.id);
  if (!before) return [state, []];
  if (e.type === "move") {
    const fingers = new Map(state.fingers).set(e.id, at);
    if (state.mode === "pinch" && state.pinch) {
      const now = pair(fingers);
      const was = pair(state.fingers);
      const moved =
        state.pinch.moved || Math.abs(now.gap - state.pinch.gap) > TAP_SLOP || distance(now.middle, state.pinch.middle) > TAP_SLOP;
      const next = { ...state, fingers, pinch: { ...state.pinch, moved } };
      if (!moved || was.gap === 0) return [next, []];
      return [
        next,
        [
          {
            type: "pinch",
            factor: now.gap / was.gap,
            at: now.middle,
            dx: now.middle.x - was.middle.x,
            dy: now.middle.y - was.middle.y,
          },
        ],
      ];
    }
    if (state.mode === "press" && distance(at, state.start) <= TAP_SLOP) return [{ ...state, fingers }, []];
    if (state.mode !== "press" && state.mode !== "drag") return [{ ...state, fingers }, []];
    const samples = [...state.samples.filter((s) => e.t - s.t <= SPEED_WINDOW_MS), { ...at, t: e.t }];
    // The first step of a drag includes what was held back while it could still be a tap.
    const from = state.mode === "press" ? state.start : before;
    return [
      { ...state, mode: "drag", fingers, samples, lastTap: null },
      [{ type: "drag", dx: at.x - from.x, dy: at.y - from.y, from: state.start }],
    ];
  }
  // up
  const fingers = new Map(state.fingers);
  fingers.delete(e.id);
  const left: GestureState = { ...state, fingers, mode: fingers.size === 0 ? "idle" : "spent" };
  if (state.mode === "press") {
    if (state.catching || e.t - state.start.t >= TAP_MS) return [{ ...left, lastTap: null }, []];
    const last = state.lastTap;
    const double = last !== null && state.start.t - last.t <= DOUBLE_MS && distance(state.start, last) <= DOUBLE_SLOP;
    const { x, y } = state.start;
    return [{ ...left, lastTap: double ? null : { x, y, t: e.t } }, [{ type: "tap", x, y, clicks: double ? 2 : 1 }]];
  }
  if (state.mode === "drag") {
    const v = speed([...state.samples, { ...at, t: e.t }], e.t);
    return [left, [{ type: "fling", vx: v.x, vy: v.y, from: state.start }]];
  }
  // The first finger of two to lift decides whether they tapped.
  if (state.mode === "pinch" && state.pinch && !state.pinch.moved && e.t - state.pinch.t < TAP_MS) {
    const double = state.lastPairTap !== null && state.pinch.t - state.lastPairTap <= DOUBLE_MS;
    return [{ ...left, lastPairTap: double ? null : e.t }, double ? [{ type: "fit" }] : []];
  }
  return [left, []];
}
