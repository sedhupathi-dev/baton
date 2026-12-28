import { describe, expect, it } from "vitest";
import { buttonName, isPasteShortcut, modifiers, toPage } from "./mapping.ts";

describe("toPage", () => {
  const screen = { width: 1920, height: 1080 };
  it("scales a point on the shown canvas to page pixels", () => {
    expect(toPage(100 + 480, 50 + 270, { left: 100, top: 50, width: 960, height: 540 }, screen)).toEqual({ x: 960, y: 540 });
  });
  it("keeps points inside the page", () => {
    expect(toPage(-20, 9999, { left: 0, top: 0, width: 960, height: 540 }, screen)).toEqual({ x: 0, y: 1079 });
  });
});

describe("keyboard and mouse fields", () => {
  it("packs modifiers as CDP bits", () => {
    expect(modifiers({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: true })).toBe(1 | 2 | 8);
  });
  it("names mouse buttons", () => {
    expect([0, 1, 2, 3].map(buttonName)).toEqual(["left", "middle", "right", "none"]);
  });
  it("leaves Ctrl/Cmd+V to the paste event", () => {
    expect(isPasteShortcut({ key: "v", ctrlKey: true, metaKey: false })).toBe(true);
    expect(isPasteShortcut({ key: "V", ctrlKey: false, metaKey: true })).toBe(true);
    expect(isPasteShortcut({ key: "v", ctrlKey: false, metaKey: false })).toBe(false);
  });
});
