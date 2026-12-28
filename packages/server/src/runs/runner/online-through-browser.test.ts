import { afterEach, describe, expect, it, vi } from "vitest";
import type { CdpConnection } from "../../live/cdp.ts";
import { onlineThroughBrowser } from "./online-through-browser.ts";

const URLS = ["https://app.example.com/"];

afterEach(() => vi.restoreAllMocks());

describe("the connection check through the browser", () => {
  it("never falls back to a request of its own", async () => {
    const node = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    expect(await onlineThroughBrowser(URLS, () => Promise.reject(new Error("the browser is gone")))).toBe(false);
    expect(node).not.toHaveBeenCalled();
  });

  it("gives up in time, and closes a connection that comes too late", async () => {
    const close = vi.fn();
    let connected: (c: CdpConnection) => void = () => {};
    const connecting = new Promise<CdpConnection>((resolve) => {
      connected = resolve;
    });
    expect(await onlineThroughBrowser(URLS, () => connecting, 20)).toBe(false);
    connected({ close } as unknown as CdpConnection);
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("closes the connection, and with it the tab, when the browser stops answering", async () => {
    const close = vi.fn();
    const silent = { close, send: () => new Promise(() => {}), on: () => () => {} } as unknown as CdpConnection;
    expect(await onlineThroughBrowser(URLS, async () => silent, 20)).toBe(false);
    expect(close).toHaveBeenCalled();
  });

  /** A browser that upgrades `http://app.example.com/` by itself; the https address answers `status`. */
  function upgrading(status: number | undefined) {
    let paused: (e: unknown, sessionId: string) => void = () => {};
    const pause = (url: string, more: object) => paused({ requestId: url, request: { url }, ...more }, "s");
    return {
      close: () => {},
      on: (_event: string, listener: (e: unknown, sessionId: string) => void) => {
        paused = listener;
        return () => {};
      },
      send: async (method: string, params: { expression?: string }) => {
        if (method !== "Runtime.evaluate") return { targetId: "t", sessionId: "s" };
        if (params.expression?.includes('"http://app.example.com/"')) {
          const responseHeaders = [
            { name: "Location", value: "https://app.example.com/" },
            { name: "Non-Authoritative-Reason", value: "HSTS" },
          ];
          pause("http://app.example.com/", { responseStatusCode: 307, responseHeaders });
        } else pause("https://app.example.com/", status === undefined ? {} : { responseStatusCode: status });
        return {};
      },
    } as unknown as CdpConnection;
  }

  it.each([
    [200, true],
    [503, false],
    [undefined, false],
  ])("doesn't take Chrome's own redirect for an answer, and goes by the https one (%s)", async (status, expected) => {
    expect(await onlineThroughBrowser(["http://app.example.com/"], async () => upgrading(status), 100)).toBe(expected);
  });

  /** A site that answers with the header itself. */
  function marking(status: number, location?: string) {
    let paused: (e: unknown, sessionId: string) => void = () => {};
    return {
      close: () => {},
      on: (_event: string, listener: (e: unknown, sessionId: string) => void) => {
        paused = listener;
        return () => {};
      },
      send: async (method: string, params: { expression?: string }) => {
        if (method !== "Runtime.evaluate") return { targetId: "t", sessionId: "s" };
        const url = "http://app.example.com/";
        if (!params.expression?.includes(`"${url}"`)) return {};
        const responseHeaders = [{ name: "Non-Authoritative-Reason", value: "site" }];
        if (location !== undefined) responseHeaders.push({ name: "Location", value: location });
        paused({ requestId: url, request: { url }, responseStatusCode: status, responseHeaders }, "s");
        return {};
      },
    } as unknown as CdpConnection;
  }

  it.each([
    ["an answer", 200, undefined],
    ["a redirect elsewhere", 307, "https://other.example.com/"],
    ["a redirect to another path", 307, "https://app.example.com/sign-in"],
    ["another kind of redirect", 301, "https://app.example.com/"],
  ])("takes %s with that header for the site's own", async (_what, status, location) => {
    expect(await onlineThroughBrowser(["http://app.example.com/"], async () => marking(status, location), 100)).toBe(true);
  });
});
