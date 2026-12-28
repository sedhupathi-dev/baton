import { describe, expect, it } from "vitest";
import { toPage, zoomedRect } from "../mapping.ts";
import { readViewport } from "./useViewport.ts";
import { centreOn, clampView, decay, FIT, panBy, zoomAnnouncement, zoomAt, zoomLabel } from "./zoom.ts";

const fit = { width: 390, height: 220 };
const rect = { left: 0, top: 300, ...fit };
const page = { width: 1280, height: 720 };

describe("zoom", () => {
  it("keeps the spot under the fingers in place", () => {
    const at = { x: 100, y: 60 };
    const view = zoomAt(FIT, 2.5, at, fit);
    const shown = zoomedRect(rect, view);
    expect(toPage(rect.left + at.x, rect.top + at.y, shown, page)).toEqual(toPage(rect.left + at.x, rect.top + at.y, rect, page));
  });

  it("maps a tap to the page when zoomed and moved", () => {
    const view = panBy(zoomAt(FIT, 2, { x: 0, y: 0 }, fit), -390, -220, fit);
    // The middle of the fitted place now shows the point three quarters across and down.
    expect(toPage(rect.left + 195, rect.top + 110, zoomedRect(rect, view), page)).toEqual({ x: 960, y: 540 });
  });

  it("stays between 1× and 4× and never uncovers the fitted place", () => {
    expect(zoomAt(FIT, 10, { x: 0, y: 0 }, fit).scale).toBe(4);
    expect(zoomAt({ scale: 3, tx: -100, ty: -100 }, 0.2, { x: 0, y: 0 }, fit)).toEqual(FIT);
    expect(clampView({ scale: 2, tx: 50, ty: -5000 }, fit)).toEqual({ scale: 2, tx: 0, ty: -220 });
    expect(panBy(FIT, 40, 40, fit)).toEqual(FIT);
  });

  it("brings a spot to the middle of what can be seen, zooming for typing from the whole page", () => {
    const view = centreOn(FIT, { x: 0.5, y: 0.5 }, { x: 195, y: 90 }, fit);
    expect(view.scale).toBe(1.8);
    expect(view.tx + 0.5 * fit.width * view.scale).toBeCloseTo(195);
    expect(view.ty + 0.5 * fit.height * view.scale).toBeCloseTo(90);
    expect(centreOn({ scale: 3, tx: 0, ty: 0 }, { x: 0, y: 0 }, { x: 195, y: 90 }, fit).scale).toBe(3);
  });

  it("says the level", () => {
    expect([zoomLabel(1), zoomLabel(2), zoomAnnouncement(1), zoomAnnouncement(2)]).toEqual([
      "1×",
      "2.0×",
      "Fit to screen",
      "Zoomed to 200%",
    ]);
  });

  it("slows a flung picture until it stops", () => {
    let v = { x: 1, y: 0 };
    expect(decay(v, 16).x).toBeCloseTo(0.92);
    let frames = 0;
    while (v.x > 0) {
      v = decay(v, 16);
      frames++;
    }
    expect(frames).toBeLessThan(60);
  });

  it("takes the keyboard to be up when much of the window is covered", () => {
    expect(readViewport({ height: 500, offsetTop: 0 }, 844)).toEqual({ height: 500, top: 0, keyboard: true });
    expect(readViewport({ height: 780, offsetTop: 0 }, 844).keyboard).toBe(false);
    expect(readViewport(null, 844)).toEqual({ height: null, top: 0, keyboard: false });
  });
});
