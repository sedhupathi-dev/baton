import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  effectiveGlobal,
  GlobalOverrides,
  resolveScoped,
  ScopedOverrides,
  scopedValues,
  settingsPatch,
} from "./settings.ts";

describe("resolveScoped", () => {
  it("takes the most specific value and says where it came from", () => {
    const r = resolveScoped({ idleCloseMin: 20, windowSize: "1366,768" }, { idleCloseMin: 5 }, { takeoverTimeoutMin: null });
    expect(r.idleCloseMin).toEqual({ value: 5, source: "group" });
    expect(r.windowSize).toEqual({ value: "1366,768", source: "global" });
    expect(r.takeoverTimeoutMin).toEqual({ value: null, source: "profile" });
    expect(r.defaultPriority).toEqual({ value: 0, source: "default" });
  });
  it("treats null as a real value (takeover timeout: never)", () => {
    expect(resolveScoped({}, { takeoverTimeoutMin: null }).takeoverTimeoutMin.value).toBeNull();
  });
  it("adds up redactSelectors over the levels instead of replacing them", () => {
    const r = resolveScoped({ redactSelectors: [".a", ".b"] }, { redactSelectors: [] }, { redactSelectors: [".c", ".a"] });
    expect(r.redactSelectors).toEqual({ value: [".a", ".b", ".c"], source: "profile" });
    expect(resolveScoped({ redactSelectors: [".a"] }, {}).redactSelectors).toEqual({ value: [".a"], source: "global" });
    expect(ScopedOverrides.safeParse({ redactSelectors: Array(51).fill("p") }).success).toBe(false);
  });
  it("gives plain values", () => {
    expect(scopedValues(resolveScoped({}, {})).runsPerProfile).toBe("one-per-site");
  });
});

describe("settings schemas", () => {
  it("fills defaults for global settings", () => {
    expect(effectiveGlobal({ maxBrowsers: 3 })).toEqual({ ...DEFAULT_SETTINGS, maxBrowsers: 3 });
    expect(effectiveGlobal({}).displayMode).toBe("auto");
  });
  it("accepts valid display modes and rejects invalid ones", () => {
    for (const displayMode of ["auto", "xvfb", "window", "headless"] as const) {
      expect(GlobalOverrides.safeParse({ displayMode }).success).toBe(true);
    }
    expect(GlobalOverrides.safeParse({ displayMode: "wayland" }).success).toBe(false);
    expect(ScopedOverrides.safeParse({ displayMode: "headless" }).success).toBe(false);
  });
  it("rejects unknown and invalid keys", () => {
    expect(GlobalOverrides.safeParse({ maxBrowser: 3 }).success).toBe(false);
    expect(GlobalOverrides.safeParse({ maxBrowsers: 0 }).success).toBe(false);
    expect(ScopedOverrides.safeParse({ maxBrowsers: 3 }).success).toBe(false); // global only
    expect(ScopedOverrides.safeParse({ windowSize: "big" }).success).toBe(false);
  });
  it("patches only name known keys to unset", () => {
    const patch = settingsPatch(ScopedOverrides);
    expect(patch.safeParse({ unset: ["idleCloseMin"] }).success).toBe(true);
    expect(patch.safeParse({ unset: ["nope"] }).success).toBe(false);
  });
});

describe("a profile's proxy settings", () => {
  const group = { proxy: "http://proxy.example.com:8080", proxySecret: "proxy-login", proxyBypass: ["app.example.com"] };

  it("come from the group", () => {
    const resolved = resolveScoped({}, group, {});
    expect(resolved.proxy).toEqual({ value: group.proxy, source: "group" });
    expect(resolved.proxySecret).toEqual({ value: "proxy-login", source: "group" });
    expect(resolved.proxyBypass).toEqual({ value: ["app.example.com"], source: "group" });
  });

  it("come together from one level: another proxy never gets the group's password or bypass list", () => {
    const resolved = resolveScoped({}, group, { proxy: "http://other.example.com:3128" });
    expect(resolved.proxy).toEqual({ value: "http://other.example.com:3128", source: "profile" });
    expect(resolved.proxySecret).toEqual({ value: null, source: "profile" });
    expect(resolved.proxyBypass).toEqual({ value: [], source: "profile" });
  });

  it("aren't global settings", () => {
    expect(GlobalOverrides.safeParse({ proxy: "http://proxy.example.com:8080" }).success).toBe(false);
  });
});
