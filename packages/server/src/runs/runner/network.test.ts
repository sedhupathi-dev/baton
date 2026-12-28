import { minutes } from "@baton/sdk";
import { describe, expect, it } from "vitest";
import { checkUrls, isConnectionError, isTimeout, online, waitForConnection } from "./network.ts";

describe("dropped connections", () => {
  it("are Chrome's connection errors, not every net:: error", () => {
    expect(isConnectionError("page.goto: net::ERR_INTERNET_DISCONNECTED at https://app.example.com/")).toBe(true);
    expect(isConnectionError("net::ERR_NAME_NOT_RESOLVED")).toBe(true);
    expect(isConnectionError("net::ERR_CONNECTION_RESET")).toBe(true);
    expect(isConnectionError("page.goto: net::ERR_EMPTY_RESPONSE")).toBe(true);
    expect(isConnectionError("net::ERR_ABORTED; maybe frame was detached?")).toBe(false);
    expect(isConnectionError("net::ERR_CERT_AUTHORITY_INVALID")).toBe(false);
    expect(isConnectionError("net::ERR_CONNECTION_RESETTING")).toBe(false);
    expect(isConnectionError("locator.click: Timeout 10000ms exceeded")).toBe(false);
  });
  it("include a refused tunnel only behind a proxy", () => {
    const refused = "page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://app.example.com/";
    expect(isConnectionError(refused)).toBe(false);
    expect(isConnectionError(refused, true)).toBe(true);
    expect(isConnectionError("net::ERR_CERT_AUTHORITY_INVALID", true)).toBe(false);
  });
  it("include timeouts only by name (then the connection is checked)", () => {
    const timeout = Object.assign(new Error("locator.click: Timeout 10000ms exceeded"), { name: "TimeoutError" });
    expect(isTimeout(timeout)).toBe(true);
    expect(isTimeout(new Error("Timeout in the message only"))).toBe(false);
  });
});

describe("the connection check", () => {
  it("uses the check URL, else the sites, else the page's site", () => {
    expect(checkUrls("https://status.example.com/ping", ["app.example.com"], "https://app.example.com/x")).toEqual([
      "https://status.example.com/ping",
    ]);
    expect(checkUrls(undefined, ["app.example.com", "https://accounts.example.com/"], "about:blank")).toEqual([
      "https://app.example.com/",
      "https://accounts.example.com/",
    ]);
    expect(checkUrls(undefined, [], "http://127.0.0.1:4600/listings/new?x=1")).toEqual(["http://127.0.0.1:4600"]);
    expect(checkUrls(undefined, [], "about:blank")).toEqual([]);
  });
  it("is online when every URL answers below 500", async () => {
    const answers: Record<string, number | Error> = {
      "https://a/": 200,
      "https://b/": 404,
      "https://c/": 503,
      "https://d/": new Error("fetch failed"),
    };
    const fake = (async (url: string) => {
      const a = answers[url];
      if (a instanceof Error) throw a;
      return new Response(null, { status: a ?? 200 });
    }) as unknown as typeof fetch;
    expect(await online(["https://a/", "https://b/"], fake)).toBe(true);
    expect(await online(["https://a/", "https://c/"], fake)).toBe(false);
    expect(await online(["https://d/"], fake)).toBe(false);
    expect(await online([], fake)).toBe(true);
  });
  it("waits until the connection works, or gives up after the limit", async () => {
    let t = 0;
    const waits: number[] = [];
    const wait = async (ms: number) => {
      waits.push(ms);
      t += ms;
    };
    let answers = [false, false, true];
    const back = await waitForConnection({
      isOnline: async () => answers.shift() ?? false,
      wait,
      upTo: minutes(30),
      pollMs: 15_000,
      now: () => t,
    });
    expect({ back, waits }).toEqual({ back: true, waits: [15_000, 15_000] });

    t = 0;
    waits.length = 0;
    answers = [];
    const gaveUp = await waitForConnection({ isOnline: async () => false, wait, upTo: minutes(1), pollMs: 25_000, now: () => t });
    expect({ gaveUp, waits }).toEqual({ gaveUp: false, waits: [25_000, 25_000, 10_000] });
  });
});
