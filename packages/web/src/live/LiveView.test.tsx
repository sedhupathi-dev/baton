// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { copyTextMock } = vi.hoisted(() => ({ copyTextMock: vi.fn() }));
vi.mock("../components/Copy.tsx", async (importOriginal) => ({
  ...(await importOriginal()),
  copyText: copyTextMock,
}));

import { LiveView } from "./LiveView.tsx";

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { reason: string }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readonly sent: unknown[] = [];

  constructor() {
    MockWebSocket.instances.push(this);
  }

  send(message: string) {
    this.sent.push(JSON.parse(message));
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  message(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  close() {
    this.readyState = 3;
    this.onclose?.({ reason: "closed" });
  }
}

describe("LiveView copy flow", () => {
  let socket: MockWebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    copyTextMock.mockReset();
    copyTextMock.mockResolvedValue(true);
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <LiveView profile="acct-a" />
      </QueryClientProvider>,
    );
    const created = MockWebSocket.instances[0];
    if (!created) throw new Error("the live view did not open a WebSocket");
    socket = created;
    act(() => {
      socket.open();
      socket.message({ type: "tabs", tabs: [] });
      socket.message({ type: "control", control: { you: true, by: { kind: "person", name: "acct-a" }, run: null } });
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says so instead of sending files that are too big for one message", async () => {
    act(() => socket.message({ type: "fileChooser", chooser: { multiple: false } }));
    const file = new File(["x"], "big.bin");
    Object.defineProperty(file, "size", { value: 25 * 1024 * 1024 + 1 });
    const input = screen.getByLabelText("File");
    await act(async () => void fireEvent.change(input, { target: { files: [file] } }));
    expect(screen.getByRole("alert").textContent).toContain("files over 25 MB");
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "files")).toHaveLength(0);
  });

  it("uses the copy shortcut without sending either key event to the page", () => {
    const canvas = screen.getByTestId("live-canvas");
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", ctrlKey: true });
    fireEvent.keyUp(canvas, { key: "c", code: "KeyC", ctrlKey: true });
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "copy")).toHaveLength(1);
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "key")).toHaveLength(0);
  });

  it("ignores a second request while the first copy is waiting", () => {
    const button = screen.getByRole("button", { name: "Copy selected text from page" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "copy")).toHaveLength(1);
  });

  it("disables the copy button after a slow response and does nothing when disconnected", async () => {
    const button = screen.getByRole("button", { name: "Copy selected text from page" }) as HTMLButtonElement;
    fireEvent.click(button);
    await new Promise((resolve) => setTimeout(resolve, 275));
    expect(button.disabled).toBe(true);
    act(() => socket.close());
    fireEvent.click(button);
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "copy")).toHaveLength(1);
  });

  it("ends the wait when the connection closes without a delayed timeout error", async () => {
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
      act(() => socket.close());
      await act(() => vi.advanceTimersByTimeAsync(3100));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "Copy selected text from page" }).getAttribute("aria-busy")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports truncation after an automatic copy", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    await act(async () => {
      socket.message({ type: "selection", text: "short", truncated: true });
    });
    expect(await screen.findByText(/shortened to 100,000 characters/)).toBeTruthy();
  });

  it("ends the wait on a failed read without creating a result or overriding an error", () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    act(() => socket.message({ type: "selection", failed: true }));
    expect(screen.queryByText("Nothing selected on the page")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    expect(socket.sent.filter((message) => (message as { type?: string }).type === "copy")).toHaveLength(2);
  });

  it("preserves the server's refusal message when the selection fails", () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    act(() => {
      socket.message({ type: "error", message: "a viewer is in control of this tab; you're watching" });
      socket.message({ type: "selection", failed: true });
    });
    expect(screen.getByRole("alert").textContent).toContain("a viewer is in control of this tab; you're watching");
    expect(screen.queryByText("Nothing selected on the page")).toBeNull();
  });

  it("traps focus, closes on Escape, and waits for the native copy event to finish", async () => {
    copyTextMock.mockResolvedValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    await act(async () => {
      socket.message({ type: "selection", text: "private text", truncated: false });
    });
    const dialog = screen.getByRole("dialog", { name: "Copy text from the page" });
    const area = screen.getByLabelText("Selected text from the page") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(area);
    const close = screen.getByRole("button", { name: /^Close$/ });
    close.focus();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(area);
    const outerKey = vi.fn();
    window.addEventListener("keydown", outerKey);
    fireEvent.keyDown(dialog, { key: "Escape" });
    window.removeEventListener("keydown", outerKey);
    expect(outerKey).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Copy text from the page" })).toBeNull();

    copyTextMock.mockResolvedValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Copy selected text from page" }));
    await act(async () => {
      socket.message({ type: "selection", text: "private text", truncated: false });
    });
    const copyArea = screen.getByLabelText("Selected text from the page");
    fireEvent.copy(copyArea);
    expect(screen.getByRole("dialog", { name: "Copy text from the page" })).toBeTruthy();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole("dialog", { name: "Copy text from the page" })).toBeNull();
  });
});

describe("LiveView for an operator", () => {
  let socket: MockWebSocket;
  const tabs = (active: string) => ({
    type: "tabs",
    tabs: [
      { id: "popup", title: "Code", url: "https://app.example.com/code", active: active === "popup" },
      { id: "own", title: "Run page", url: "https://app.example.com/run", active: active === "own", own: true },
    ],
  });
  const sent = (type: string) => socket.sent.filter((m) => (m as { type: string }).type === type);

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LiveView profile="acct-a" limited />
      </QueryClientProvider>,
    );
    socket = MockWebSocket.instances[0] as MockWebSocket;
    act(() => {
      socket.open();
      socket.message({ type: "screen", width: 800, height: 600 });
      socket.message(tabs("own"));
      socket.message({ type: "control", control: { you: true, by: { kind: "person", name: "sam" }, run: null } });
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("names its claims as soon as it's connected", () => {
    expect(socket.sent[0]).toEqual({ type: "claims", claims: [] });
  });

  it("has no new tab, and no close button on the run's own tab", () => {
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close Run page" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close Code" })).toBeTruthy();
  });

  it("sends neither the middle button nor the keys that paste", () => {
    const canvas = screen.getByTestId("live-canvas");
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
    fireEvent.mouseDown(canvas, { button: 1 });
    fireEvent.mouseUp(canvas, { button: 1 });
    for (const key of [{ key: "v", ctrlKey: true }, { key: "Insert", shiftKey: true }, { key: "Paste" }]) fireEvent.keyDown(canvas, key);
    expect(sent("mouse")).toEqual([]);
    expect(sent("key")).toEqual([]);
    fireEvent.mouseDown(canvas, { button: 0 });
    fireEvent.keyDown(canvas, { key: "a", code: "KeyA" });
    expect(sent("mouse")).toHaveLength(1);
    expect(sent("key")).toHaveLength(1);
  });

  it("says another tab is in front, sends nothing to it, and goes back to the run's tab", () => {
    act(() => {
      socket.message({ type: "elsewhere", message: "another tab is in front" });
      socket.message(tabs("none"));
    });
    expect(screen.getByText("Another tab is in front.")).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("live-canvas"), { key: "a", code: "KeyA" });
    expect(sent("key")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Go to the run's tab" }));
    expect(sent("tab")).toEqual([{ type: "tab", action: "activate", id: "own" }]);

    act(() => {
      socket.message({ type: "screen", width: 800, height: 600 });
      socket.message(tabs("own"));
    });
    expect(screen.queryByText("Another tab is in front.")).toBeNull();
  });

  it("shows why the view ended as it's told", () => {
    act(() => socket.message({ type: "closed", reason: "the run went on" }));
    expect(screen.getByText("The live view ended: the run went on.")).toBeTruthy();
  });
});
