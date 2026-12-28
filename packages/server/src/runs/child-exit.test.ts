import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onExitAfterMessages } from "./child-exit.ts";

class FakeChild extends EventEmitter {
  connected = true;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("onExitAfterMessages", () => {
  it("waits for messages emitted after exit to be handled before disconnect", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const events: string[] = [];
    child.on("message", () => events.push("message"));
    onExitAfterMessages(child, (code) => events.push(`exit ${code}`));

    child.emit("exit", 0);
    child.emit("message", "last");
    expect(events).toEqual(["message"]);

    child.connected = false;
    child.emit("disconnect");
    expect(events).toEqual(["message", "exit 0"]);
    vi.runAllTimers();
    expect(events).toEqual(["message", "exit 0"]);
  });

  it("calls onExit at once when the channel was closed before exit", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const onExit = vi.fn();
    onExitAfterMessages(child, onExit);

    child.connected = false;
    child.emit("exit", 0);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(0);
    vi.runAllTimers();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("calls onExit at exit when disconnect came first", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const onExit = vi.fn();
    onExitAfterMessages(child, onExit);

    child.connected = false;
    child.emit("disconnect");
    expect(onExit).not.toHaveBeenCalled();

    child.emit("exit", 3);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(3);
    vi.runAllTimers();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("calls onExit after graceMs when the channel never closes", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const onExit = vi.fn();
    onExitAfterMessages(child, onExit, 1_000);

    child.emit("exit", 2);
    vi.advanceTimersByTime(999);
    expect(onExit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(2);

    child.connected = false;
    child.emit("disconnect");
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("uses a 5 second grace period by default", () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const onExit = vi.fn();
    onExitAfterMessages(child, onExit);

    child.emit("exit", null);
    vi.advanceTimersByTime(4_999);
    expect(onExit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(null);
  });
});
