// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu } from "./Menu.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function opened() {
  render(
    <>
      <div data-testid="log">a log that follows its last line</div>
      <Menu className="btn" label="Actions" items={[{ label: "Sign out", onSelect: () => {} }]}>
        …
      </Menu>
    </>,
  );
  const button = screen.getByRole("button", { name: "Actions" });
  let top = 100;
  vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => ({ top, left: 10, right: 40, bottom: top + 30 }) as DOMRect);
  fireEvent.click(button);
  return { moveTo: (next: number) => (top = next) };
}

describe("a menu", () => {
  it("stays open when something else on the page scrolls", () => {
    opened();
    fireEvent.scroll(screen.getByTestId("log"));
    fireEvent.scroll(window);
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  it("closes at a tap outside, on a touch screen, without passing it on", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    opened();
    const backdrop = document.querySelector(".menu-backdrop");
    if (!backdrop) throw new Error("nothing is over the page while the menu is open");
    // Still there after `mousedown`, so that the rest of the tap lands on it too.
    fireEvent.mouseDown(backdrop);
    expect(screen.queryByRole("menu")).not.toBeNull();
    fireEvent.click(backdrop);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.querySelector(".menu-backdrop")).toBeNull();
  });

  it("lays nothing over the page for a mouse, and closes at a click outside", () => {
    opened();
    expect(document.querySelector(".menu-backdrop")).toBeNull();
    fireEvent.mouseDown(screen.getByTestId("log"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes when its button is scrolled away from it", () => {
    const { moveTo } = opened();
    moveTo(40);
    fireEvent.scroll(window);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
