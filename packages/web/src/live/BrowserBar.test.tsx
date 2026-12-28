// @vitest-environment jsdom

import type { Tab, ViewerMessage } from "@baton/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserBar, type PageLoad } from "./BrowserBar.tsx";

afterEach(cleanup);

const pageAtRest: PageLoad = { loading: false, goingTo: null, failed: false };
const tabs: Tab[] = [{ id: "tab-a", title: "Home", url: "https://app.example.com/home", active: true }];

function renderBar(page: PageLoad = pageAtRest, disabled = false, onSend = vi.fn<(message: ViewerMessage) => void>()) {
  const view = render(<BrowserBar tabs={tabs} page={page} send={onSend} disabled={disabled} fullscreen={false} onFullscreen={() => {}} />);
  return { ...view, onSend };
}

describe("BrowserBar address loading states", () => {
  it("shows a pending destination without trusted site styling", () => {
    renderBar({ loading: true, goingTo: "https://next.example.com/settings", failed: false });

    const omnibox = document.querySelector(".omnibox");
    const shown = document.querySelector(".omnibox-shown");
    expect(omnibox?.classList.contains("loading")).toBe(true);
    expect(omnibox?.getAttribute("aria-busy")).toBe("true");
    expect(document.querySelector(".omnibox-badge.loading .spinner")).not.toBeNull();
    expect(document.querySelector(".omnibox-badge.secure")).toBeNull();
    expect(shown?.textContent).toBe("Loading next.example.com/settings");
    expect(shown?.getAttribute("title")).toBe("Currently showing https://app.example.com/home — loading https://next.example.com/settings");
    expect(document.querySelector(".omnibox-shown .host")?.textContent).toBe("next.example.com");
  });

  it("keeps the committed address muted during a reload with no pending URL", () => {
    renderBar({ loading: true, goingTo: null, failed: false });

    expect(document.querySelector(".omnibox.loading")).not.toBeNull();
    expect(document.querySelector(".omnibox-badge.loading .spinner")).not.toBeNull();
    expect(document.querySelector(".omnibox-shown")?.textContent).toBe("app.example.com/home");
    expect(screen.getByRole("button", { name: "Stop loading" }).getAttribute("title")).toBe("Stop loading");
  });

  it("does not replace text being edited when the page state changes", () => {
    const view = renderBar({ loading: true, goingTo: "https://next.example.com/", failed: false });
    const address = screen.getByRole("textbox", { name: "Address" }) as HTMLInputElement;
    fireEvent.focus(address);
    fireEvent.change(address, { target: { value: "my correction" } });

    view.rerender(
      <BrowserBar
        tabs={tabs}
        page={{ loading: false, goingTo: null, failed: false }}
        send={view.onSend}
        disabled={false}
        fullscreen={false}
        onFullscreen={() => {}}
      />,
    );

    expect(address.value).toBe("my correction");
    expect(document.querySelector(".omnibox")?.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps Stop visible but disabled while watching, and sends it only when enabled", () => {
    const onSend = vi.fn<(message: ViewerMessage) => void>();
    const view = renderBar({ loading: true, goingTo: null, failed: false }, true, onSend);
    const stop = screen.getByRole("button", { name: "Stop loading" });
    expect((stop as HTMLButtonElement).disabled).toBe(true);
    expect(stop.querySelector(".icon")).not.toBeNull();

    view.rerender(
      <BrowserBar
        tabs={tabs}
        page={{ loading: true, goingTo: null, failed: false }}
        send={onSend}
        disabled={false}
        fullscreen={false}
        onFullscreen={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop loading" }));
    expect(onSend).toHaveBeenCalledWith({ type: "history", action: "stop" });
  });

  it("shows an error page with the non-secure browser badge", () => {
    renderBar({ loading: false, goingTo: null, failed: true });

    expect(document.querySelector(".omnibox-badge.other")).not.toBeNull();
    expect(document.querySelector(".omnibox-badge.secure")).toBeNull();
  });

  it("offers copy only when in control and invokes the copy action", () => {
    const onCopy = vi.fn();
    const { rerender } = render(
      <BrowserBar
        tabs={tabs}
        page={pageAtRest}
        send={vi.fn()}
        disabled={false}
        fullscreen={false}
        onFullscreen={() => {}}
        onCopy={onCopy}
      />,
    );
    const copy = screen.getByRole("button", { name: "Copy selected text from page" });
    expect((copy as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(copy);
    expect(onCopy).toHaveBeenCalledOnce();

    rerender(
      <BrowserBar
        tabs={tabs}
        page={pageAtRest}
        send={vi.fn()}
        disabled={true}
        fullscreen={false}
        onFullscreen={() => {}}
        onCopy={onCopy}
      />,
    );
    expect((screen.getByRole("button", { name: "Copy selected text from page" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
