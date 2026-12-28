// @vitest-environment jsdom

import type { Client, ViewerMessage } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClaim } from "../../claims.ts";
import { LiveAccessContext } from "../access.ts";
import { LiveView } from "../LiveView.tsx";
import { PHONE_QUERY, SIDEWAYS_QUERY, TOUCH_QUERY, useMedia } from "./useViewport.ts";

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { reason: string }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readonly sent: ViewerMessage[] = [];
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
    this.onclose?.({ reason: "" });
  }
}

/** What the viewer did to the browser: everything but the claims sent along. */
const input = (s: MockWebSocket) => s.sent.filter((m) => m.type !== "claims");
const keys = (s: MockWebSocket) => input(s).flatMap((m) => (m.type === "key" && m.event === "down" ? [m.key] : []));

const YOU = { you: true, by: { kind: "person", name: "dana" }, run: null };
const SCRIPT = { you: false, by: { kind: "script", name: null }, run: "r1" };

/** Which of the media queries hold. */
function media(...queries: string[]) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: queries.includes(query),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const run = (over: object = {}) => ({ id: "r1", automation: "upload-listing", status: "needs_takeover", atEnd: false, ...over });

function open(control: object = YOU, calls: Record<string, () => unknown> = {}, limited = false) {
  const call = vi.fn(async (name: string) => calls[name]?.() ?? {});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LiveAccessContext.Provider value={{ api: { call } as unknown as Client, linked: true, keeps: true }}>
        <LiveView profile="acct-a" limited={limited} />
      </LiveAccessContext.Provider>
    </QueryClientProvider>,
  );
  const socket = MockWebSocket.instances.at(-1);
  if (!socket) throw new Error("the live view did not open a WebSocket");
  start(socket, control);
  return { socket, call };
}

function start(socket: MockWebSocket, control: object) {
  act(() => {
    socket.open();
    socket.message({ type: "screen", width: 1000, height: 500 });
    socket.message({ type: "tabs", tabs: [] });
    socket.message({ type: "control", control });
  });
}

const canvas = () => screen.getByTestId("live-canvas") as HTMLCanvasElement;
const finger = (id: number, x: number, y: number) => ({ pointerType: "touch", pointerId: id, clientX: x, clientY: y });
const field = () => screen.getByLabelText("Text to type into the page") as HTMLInputElement;
const type = (value: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Open keyboard" }));
  field().value = value;
};

beforeEach(() => {
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);
  // The picture: 500 by 250 on the screen, half the page's size.
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 250));
  media(PHONE_QUERY, TOUCH_QUERY);
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("live view on a phone: fingers", () => {
  it("clicks on the page where it was tapped", () => {
    const { socket } = open();
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    expect(input(socket).map((m) => (m.type === "mouse" ? `${m.event} ${m.button} ${m.x},${m.y}` : m.type))).toEqual([
      "move none 200,100",
      "down left 200,100",
      "up left 200,100",
    ]);
  });

  it("sends nothing while someone else is in control, however they touch", () => {
    vi.useFakeTimers();
    const { socket } = open(SCRIPT);
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    // A long press.
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    // A drag, then two fingers.
    fireEvent.pointerDown(canvas(), finger(1, 100, 200));
    fireEvent.pointerMove(canvas(), finger(1, 100, 100));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    fireEvent.pointerDown(canvas(), finger(1, 100, 100));
    fireEvent.pointerDown(canvas(), finger(2, 200, 100));
    fireEvent.pointerMove(canvas(), finger(2, 300, 100));
    fireEvent.pointerUp(canvas(), finger(2, 300, 100));
    fireEvent.pointerUp(canvas(), finger(1, 100, 100));
    act(() => void vi.advanceTimersByTime(1000));
    expect(input(socket)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Open keyboard" })).toBeNull();
  });

  it("presses no button for a touch that is cut off or gets a second finger", () => {
    vi.useFakeTimers();
    const { socket } = open();
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    fireEvent.pointerCancel(canvas(), finger(1, 100, 50));
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    fireEvent.pointerDown(canvas(), finger(2, 200, 50));
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerUp(canvas(), finger(2, 200, 50));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    expect(input(socket)).toEqual([]);
  });

  it("drops a long press under way when control is lost", () => {
    vi.useFakeTimers();
    const { socket } = open();
    fireEvent.pointerDown(canvas(), finger(1, 100, 50));
    act(() => socket.message({ type: "control", control: SCRIPT }));
    act(() => socket.message({ type: "control", control: YOU }));
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerUp(canvas(), finger(1, 100, 50));
    expect(input(socket)).toEqual([]);
  });
});

describe("live view on a phone: typing", () => {
  it("sends a code as keys, so one box per digit fills, and empties the field", () => {
    const { socket } = open();
    type("123456");
    fireEvent.click(screen.getByRole("button", { name: "Send text to page" }));
    expect(keys(socket)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(field().value).toBe("");
    expect(document.body.innerHTML).not.toContain("123456");
  });

  it("sends Enter and Backspace to the page only when the field is empty", () => {
    const { socket } = open();
    type("ab");
    fireEvent.keyDown(field(), { key: "Backspace" });
    expect(input(socket)).toEqual([]);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(keys(socket)).toEqual(["a", "b"]);
    fireEvent.keyDown(field(), { key: "Backspace" });
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Tab key" }));
    expect(keys(socket)).toEqual(["a", "b", "Backspace", "Enter", "Tab"]);
  });

  it("keeps several pasted lines apart, and sends them as one paste", () => {
    const { socket } = open();
    type("");
    fireEvent.paste(field(), { clipboardData: { getData: () => "one\ntwo" } });
    expect(field().value).toBe("one\ntwo");
    fireEvent.click(screen.getByRole("button", { name: "Send text to page" }));
    expect(input(socket)).toEqual([{ type: "paste", text: "one\ntwo" }]);
    expect(field().value).toBe("");
  });

  it.each([
    ["closing", () => fireEvent.click(screen.getByRole("button", { name: "Close keyboard" }))],
    ["losing control", (s: MockWebSocket) => act(() => s.message({ type: "control", control: SCRIPT }))],
    [
      "a dialog of the page",
      (s: MockWebSocket) => act(() => s.message({ type: "dialog", dialog: { kind: "alert", message: "", defaultPrompt: "" } })),
    ],
    ["losing the connection", (s: MockWebSocket) => act(() => s.close())],
  ])("clears what wasn't sent on %s", (_name, happen) => {
    const { socket } = open();
    type("never sent");
    const old = field();
    happen(socket);
    expect(old.value).toBe("");
    expect(screen.queryByLabelText("Text to type into the page")).toBeNull();
    expect(input(socket).filter((m) => m.type === "key" || m.type === "paste")).toEqual([]);
  });

  it("clears the field when the page is put away", () => {
    open();
    type("never sent");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(field().value).toBe("");
  });

  it("doesn't double the text when a field can't say what is selected", () => {
    open();
    type("ab");
    Object.defineProperty(field(), "selectionStart", { value: null });
    Object.defineProperty(field(), "selectionEnd", { value: null });
    fireEvent.paste(field(), { clipboardData: { getData: () => "c\nd" } });
    expect(field().value).toBe("abc\nd");
  });

  it("sends nothing typed before, after Reconnect", () => {
    const { socket } = open();
    type("never sent");
    act(() => socket.close());
    // No reason given: nothing is added to the message.
    expect(screen.getByText("Connection lost.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    const next = MockWebSocket.instances.at(-1);
    if (!next || next === socket) throw new Error("no new connection");
    start(next, YOU);
    expect(input(next)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Open keyboard" }));
    expect(field().value).toBe("");
  });
});

describe("live view on a tablet, and in a narrow window with a mouse", () => {
  it("keeps the desktop layout on a tablet, with zoom and Type under the picture", () => {
    media(TOUCH_QUERY);
    const { socket } = open();
    expect(screen.getByRole("button", { name: "Forward" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Browser actions" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open keyboard" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
    // An attached keyboard keeps working.
    fireEvent.keyDown(canvas(), { key: "a", code: "KeyA" });
    expect(keys(socket)).toEqual(["a"]);
  });

  it("has none of the touch controls on a desktop", () => {
    media();
    open();
    expect(screen.queryByRole("button", { name: "Open keyboard" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
  });

  it("takes mouse, wheel, keyboard, paste and copy as on a desktop in the phone layout", () => {
    media(PHONE_QUERY);
    const { socket } = open();
    fireEvent.mouseDown(canvas(), { button: 0, clientX: 100, clientY: 50, detail: 1 });
    fireEvent.mouseUp(canvas(), { button: 0, clientX: 100, clientY: 50, detail: 1 });
    fireEvent.wheel(canvas(), { clientX: 100, clientY: 50, deltaY: 40 });
    fireEvent.keyDown(canvas(), { key: "a", code: "KeyA" });
    fireEvent.paste(canvas(), { clipboardData: { getData: () => "pasted" } });
    fireEvent.keyDown(canvas(), { key: "c", code: "KeyC", ctrlKey: true });
    expect(input(socket).map((m) => m.type)).toEqual(["mouse", "mouse", "wheel", "key", "paste", "copy"]);
  });
});

function UsesMedia({ n }: { n: number }) {
  useMedia(PHONE_QUERY);
  return <span>{n}</span>;
}

describe("live view on a phone: sideways", () => {
  const TAB = { id: "t1", title: "Listings", url: "https://app.example.com/", active: true, own: true };
  const menu = (tabs: object[], limited: boolean) => {
    media(PHONE_QUERY, SIDEWAYS_QUERY, TOUCH_QUERY);
    const { socket } = open(YOU, {}, limited);
    act(() => socket.message({ type: "tabs", tabs }));
    const actions = screen.queryByRole("button", { name: "Run actions" });
    if (actions) fireEvent.click(actions);
    return socket;
  };

  it("has the tabs in the one menu", () => {
    const socket = menu([TAB, { id: "t2", title: "Help", url: "https://app.example.com/help", active: false }], true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Tabs" }));
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    expect(input(socket)).toEqual([{ type: "tab", action: "activate", id: "t2" }]);
  });

  it("offers a new tab there to someone who may open one", () => {
    menu([TAB], false);
    expect(screen.getByRole("menuitem", { name: "Tabs" })).toBeTruthy();
  });

  it("has no tabs item with only the run's one tab", () => {
    menu([TAB], true);
    expect(screen.queryByRole("menuitem", { name: "Tabs" })).toBeNull();
  });

  it("goes on listening to the same media query while it renders again", () => {
    const added = vi.fn();
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: added, removeEventListener: () => {} }));
    const view = render(<UsesMedia n={1} />);
    view.rerender(<UsesMedia n={2} />);
    expect(added).toHaveBeenCalledTimes(1);
  });
});

describe("live view on a phone: who is in control", () => {
  it("says that a request for control waits, and cancels it", async () => {
    writeClaim("r1", "claim-1");
    const waiting = run({ status: "running", controlRequest: { when: "step", name: "dana" } });
    const { call } = open(SCRIPT, { "runs.get": () => waiting });
    await screen.findByText("Control passes to you after this step…");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith("runs.release", { params: { id: "r1" }, body: { claim: "claim-1" } }));
    // A cancelled request is not a release to announce.
    expect(screen.queryByText("Released. Waiting for someone else.")).toBeNull();
  });

  it("asks when to take control from the script", async () => {
    const { call } = open(SCRIPT, { "runs.claim": () => ({ claimId: "claim-2", run: run() }) });
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    fireEvent.click(screen.getByRole("button", { name: "after this item" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith("runs.claim", { params: { id: "r1" }, body: { as: "web", when: "item" } }));
  });

  it("says that another tab is in front", () => {
    const { socket } = open();
    act(() => socket.message({ type: "elsewhere", message: "another tab is in front" }));
    expect(screen.getByText("Another tab is in front.", { selector: ".phone-bottom span" })).toBeTruthy();
  });

  it("goes on saying the run was finished once the spare tab is yours", async () => {
    const mine = { ...YOU, run: "r1" };
    writeClaim("r1", "claim-1");
    const { socket, call } = open(mine, { "runs.get": () => run({ atEnd: true }) });
    fireEvent.click(await screen.findByRole("button", { name: "Finish" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith("runs.resume", { params: { id: "r1" }, body: { claim: "claim-1" } }));
    // The run's tab closes, and the browser's spare tab, which no run owns, is in front.
    act(() => socket.message({ type: "control", control: YOU }));
    expect(await screen.findByText("Finished. The run is done.")).toBeTruthy();
  });
});
