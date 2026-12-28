import { describe, expect, it, vi } from "vitest";
import type { CdpConnection, CdpMethod } from "../live/cdp.ts";
import { type ProxyLogin, signInToProxy } from "./proxy-sign-in.ts";

const LOGIN: ProxyLogin = { address: { scheme: "http", host: "proxy.example.com", port: 8080 }, username: "acct-a", password: "password" };

/** A browser that answers everything except `stuck`, and whose proxy asked for the password and took it. */
function browser(stuck: CdpMethod) {
  const close = vi.fn();
  let authRequired: (e: unknown) => void = () => {};
  const connection = {
    close,
    on: (event: string, listener: (e: unknown) => void) => {
      if (event === "Fetch.authRequired") authRequired = listener;
      return () => {};
    },
    send: async (method: CdpMethod) => {
      if (method === stuck) return new Promise(() => {});
      if (method === "Runtime.evaluate") {
        authRequired({ requestId: "1", authChallenge: { source: "Proxy", origin: "http://proxy.example.com:8080" } });
      }
      return { targetId: "t", sessionId: "s" };
    },
  } as unknown as CdpConnection;
  return { connection, close };
}

describe("signing in to a proxy", () => {
  it("gives up in time on a browser that can't be connected to", async () => {
    await expect(signInToProxy(() => new Promise(() => {}), LOGIN, 20)).rejects.toThrow(/didn't answer in time/);
  });

  it.each(["Fetch.disable", "Target.closeTarget"] as const)("gives up in time when %s is never answered", async (method) => {
    const { connection, close } = browser(method);
    await expect(signInToProxy(async () => connection, LOGIN, 20)).rejects.toThrow(/didn't answer in time/);
    expect(close).toHaveBeenCalled();
  });

  it("doesn't follow a redirect of its check request", async () => {
    const { connection } = browser("Page.close");
    const send = vi.spyOn(connection, "send");
    await signInToProxy(async () => connection, LOGIN);
    expect(send).toHaveBeenCalledWith(
      "Runtime.evaluate",
      expect.objectContaining({ expression: expect.stringContaining('redirect: "manual"') }),
      "s",
    );
  });
});
