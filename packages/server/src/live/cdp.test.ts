import { afterEach, describe, expect, it, vi } from "vitest";
import { connectCdp } from "./cdp.ts";

/** A browser at the other end: a tab's commands are never answered, the tab detaches instead. */
class FakeSocket extends EventTarget {
  constructor() {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(data: string): void {
    const m = JSON.parse(data) as { id: number; sessionId?: string };
    const reply = m.sessionId
      ? { method: "Target.detachedFromTarget", params: { sessionId: m.sessionId } }
      : { id: m.id, result: { targetInfos: [] } };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) })));
  }
  close(): void {}
}

describe("CDP connection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fails what's on its way to a tab that detaches, which Chrome never answers", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const cdp = await connectCdp("ws://browser");
    await expect(cdp.send("Page.getFrameTree", undefined, "s1")).rejects.toThrow("Page.getFrameTree: the tab closed");
    await expect(cdp.send("Target.getTargets", undefined)).resolves.toEqual({ targetInfos: [] });
  });
});
