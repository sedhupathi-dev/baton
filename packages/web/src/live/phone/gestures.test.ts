import { describe, expect, it } from "vitest";
import { type Action, gesture, NO_GESTURE, type Touch } from "./gestures.ts";

function play(...events: Touch[]): Action[] {
  let state = NO_GESTURE;
  const actions: Action[] = [];
  for (const e of events) {
    const [next, done] = gesture(state, e);
    state = next;
    actions.push(...done);
  }
  return actions;
}

const down = (id: number, x: number, y: number, t: number): Touch => ({ type: "down", id, x, y, t });
const move = (id: number, x: number, y: number, t: number): Touch => ({ type: "move", id, x, y, t });
const up = (id: number, x: number, y: number, t: number): Touch => ({ type: "up", id, x, y, t });
const tap = (x: number, t: number) => [down(1, x, 10, t), up(1, x, 10, t + 50)];

describe("fingers on the picture", () => {
  it("taps where the finger first touched, and twice for a double tap", () => {
    expect(play(...tap(10, 0))).toEqual([{ type: "tap", x: 10, y: 10, clicks: 1 }]);
    expect(play(...tap(10, 0), ...tap(12, 200)).map((a) => (a.type === "tap" ? a.clicks : 0))).toEqual([1, 2]);
    expect(play(...tap(10, 0), ...tap(200, 200)).map((a) => (a.type === "tap" ? a.clicks : 0))).toEqual([1, 1]);
  });

  it("presses long once, and clicks nothing when the finger lifts", () => {
    expect(play(down(1, 10, 10, 0), { type: "hold", t: 500 }, up(1, 10, 10, 700))).toEqual([{ type: "longPress", x: 10, y: 10 }]);
    // Neither a tap nor a long press.
    expect(play(down(1, 10, 10, 0), up(1, 10, 10, 470))).toEqual([]);
  });

  it("drags and then flings at the speed it left with", () => {
    const actions = play(down(1, 10, 100, 0), move(1, 10, 80, 20), move(1, 10, 60, 40), up(1, 10, 40, 60));
    expect(actions.map((a) => a.type)).toEqual(["drag", "drag", "fling"]);
    expect(actions[0]).toMatchObject({ dx: 0, dy: -20, from: { x: 10, y: 100 } });
    expect(actions[2]).toMatchObject({ vx: 0, vy: -1 });
  });

  it("zooms with two fingers, and neither of them taps", () => {
    const actions = play(down(1, 100, 100, 0), down(2, 200, 100, 10), move(2, 300, 100, 30), up(2, 300, 100, 60), up(1, 100, 100, 70));
    expect(actions).toEqual([{ type: "pinch", factor: 2, at: { x: 200, y: 100 }, dx: 50, dy: 0 }]);
  });

  it("cancels a tap when a second finger lands", () => {
    expect(play(down(1, 10, 10, 0), down(2, 90, 10, 20), up(2, 90, 10, 40), up(1, 10, 10, 50))).toEqual([]);
  });

  it("fits the page after two taps with two fingers", () => {
    const pair = (t: number) => [down(1, 10, 10, t), down(2, 90, 10, t + 5), up(1, 10, 10, t + 50), up(2, 90, 10, t + 60)];
    expect(play(...pair(0))).toEqual([]);
    expect(play(...pair(0), ...pair(150))).toEqual([{ type: "fit" }]);
  });

  it("does nothing more once cut off", () => {
    expect(play(down(1, 10, 10, 0), { type: "cancel" }, { type: "hold", t: 600 }, up(1, 10, 10, 650))).toEqual([]);
    expect(play(down(1, 10, 100, 0), move(1, 10, 60, 20), { type: "cancel" }, up(1, 10, 40, 40)).map((a) => a.type)).toEqual(["drag"]);
  });

  it("only stops a picture that is still moving, without clicking", () => {
    expect(play({ type: "down", id: 1, x: 10, y: 10, t: 0, catching: true }, up(1, 10, 10, 40))).toEqual([]);
  });
});
