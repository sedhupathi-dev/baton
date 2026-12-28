import { describe, expect, it } from "vitest";
import { chromeArgs, screenLaunch } from "./chrome.ts";
import { linuxDisplay, linuxDisplayInfo } from "./display.ts";
import { findChrome } from "./executable.ts";
import { argValue } from "./processes.ts";
import { startXvfb, xvfbArgs, xvfbEnv } from "./xvfb.ts";

describe("findChrome", () => {
  const exe =
    (...files: string[]) =>
    (f: string) =>
      files.includes(f);

  it("uses the configured path", () => {
    expect(findChrome({ configured: "/opt/chrome", isExecutable: exe("/opt/chrome") })).toBe("/opt/chrome");
  });
  it("rejects a configured path that isn't executable", () => {
    expect(() => findChrome({ configured: "/nope", isExecutable: exe() })).toThrow(/not an executable/);
  });
  it("prefers Google Chrome over Chromium on PATH", () => {
    const found = findChrome({ path: "/a:/b", isExecutable: exe("/a/chromium", "/b/google-chrome-stable") });
    expect(found).toBe("/b/google-chrome-stable");
  });
  it("explains what to do when nothing is found", () => {
    expect(() => findChrome({ path: "/a", isExecutable: exe() })).toThrow(
      /install Google Chrome.*distribution's package.*apt install chromium.*on Debian.*Ubuntu/,
    );
  });
});

describe("xvfb", () => {
  it("builds the Xvfb command line", () => {
    expect(xvfbArgs()).toEqual(["-displayfd", "3", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"]);
  });
  it("hides Wayland from programs drawing on Xvfb", () => {
    const env = xvfbEnv(101, { WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland", HOME: "/h", DISPLAY: ":0" });
    expect(env).toEqual({ XDG_SESSION_TYPE: "x11", HOME: "/h", DISPLAY: ":101" });
  });
  it("explains how to install Xvfb when the binary is missing", async () => {
    await expect(startXvfb({ bin: "baton-nonexistent-xvfb-binary" })).rejects.toThrow(
      /not found on PATH.*apt install xvfb.*distribution's package/,
    );
  });
});

describe("chromeArgs", () => {
  const screen = { kind: "xvfb" as const, display: 99 };
  const args = chromeArgs({ userDataDir: "/p/acct-a", port: 9333, screen });

  it("produces the exact Xvfb arguments in order", () => {
    expect(args).toEqual([
      "--user-data-dir=/p/acct-a",
      "--remote-debugging-port=9333",
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
      "--ozone-platform=x11",
      "--window-size=1920,1080",
      "--window-position=0,0",
      "about:blank",
    ]);
  });
  it("uses the profile and a local-only debugging port", () => {
    expect(args).toContain("--user-data-dir=/p/acct-a");
    expect(args).toContain("--remote-debugging-port=9333");
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
  });
  it("starts a normal Chrome window: no automation mode, not headless, its own user agent", () => {
    expect(args.some((a) => /enable-automation|headless|user-agent/.test(a))).toBe(false);
  });
  it("opens about:blank unless a URL is given", () => {
    expect(args.at(-1)).toBe("about:blank");
    expect(chromeArgs({ userDataDir: "/p", port: 1, screen, url: "http://x" }).at(-1)).toBe("http://x");
  });
  it("builds window mode arguments without --ozone-platform=x11 and with occlusion flags", () => {
    const windowArgs = chromeArgs({ userDataDir: "/p/acct-a", port: 9333, screen: { kind: "window" } });
    expect(windowArgs).not.toContain("--ozone-platform=x11");
    expect(windowArgs).toContain("--disable-backgrounding-occluded-windows");
    expect(windowArgs).toContain("--disable-renderer-backgrounding");
    expect(windowArgs.some((a) => /enable-automation|headless|user-agent/.test(a))).toBe(false);
  });
  it("builds headless mode arguments with --headless=new and no user-agent override", () => {
    const headlessArgs = chromeArgs({ userDataDir: "/p/acct-a", port: 9333, screen: { kind: "headless" } });
    expect(headlessArgs).toContain("--headless=new");
    expect(headlessArgs).not.toContain("--ozone-platform=x11");
    expect(headlessArgs).not.toContain("--disable-backgrounding-occluded-windows");
    expect(headlessArgs.some((a) => /enable-automation|user-agent/.test(a))).toBe(false);
  });
});

describe("screenLaunch", () => {
  const baseEnv = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland", HOME: "/h" };

  it("strips Wayland and sets DISPLAY for xvfb", () => {
    const res = screenLaunch({ kind: "xvfb", display: 42 }, baseEnv);
    expect(res.args).toEqual(["--ozone-platform=x11"]);
    expect(res.env).toEqual({ DISPLAY: ":42", XDG_SESSION_TYPE: "x11", HOME: "/h" });
  });
  it("keeps the desktop environment as-is for window mode", () => {
    const res = screenLaunch({ kind: "window" }, baseEnv);
    expect(res.env).toEqual(baseEnv);
    expect(res.args).not.toContain("--ozone-platform=x11");
  });
  it("passes --headless=new and keeps the environment for headless mode", () => {
    const res = screenLaunch({ kind: "headless" }, baseEnv);
    expect(res.args).toEqual(["--headless=new"]);
    expect(res.env).toEqual(baseEnv);
  });
});

describe("linuxDisplay and linuxDisplayInfo", () => {
  it("reports available modes without starting anything", () => {
    const exe =
      (...files: string[]) =>
      (f: string) =>
        files.includes(f);
    expect(linuxDisplayInfo({ env: { PATH: "/usr/bin" }, isExecutable: exe("/usr/bin/Xvfb") })).toEqual({
      auto: "xvfb",
      available: { xvfb: true, window: false, headless: true },
    });
    expect(linuxDisplayInfo({ env: { PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0" }, isExecutable: exe() })).toEqual({
      auto: "xvfb",
      available: { xvfb: false, window: true, headless: true },
    });
    expect(linuxDisplayInfo({ env: { PATH: "/usr/bin", DISPLAY: ":1" }, isExecutable: exe("/usr/bin/Xvfb") })).toEqual({
      auto: "xvfb",
      available: { xvfb: true, window: true, headless: true },
    });
  });

  it("resolves auto to xvfb and starts Xvfb only when needed", async () => {
    let started = 0;
    const display = linuxDisplay({
      start: async () => {
        started++;
        return { display: 77, pid: 999, stop: () => {} };
      },
      exists: (path) => path === "/tmp/.X11-unix/X77",
      env: () => ({ DISPLAY: ":0" }),
    });

    expect(await display.ensure("headless")).toEqual({ kind: "headless" });
    expect(await display.ensure("window")).toEqual({ kind: "window" });
    expect(started).toBe(0);

    expect(await display.ensure("auto")).toEqual({ kind: "xvfb", display: 77 });
    expect(started).toBe(1);
    expect(await display.ensure("xvfb")).toEqual({ kind: "xvfb", display: 77 });
    expect(started).toBe(1);
  });

  it("reuses a preferred Xvfb display from an earlier start", async () => {
    let started = 0;
    const display = linuxDisplay({
      start: async () => {
        started++;
        return { display: 88, pid: 999, stop: () => {} };
      },
      exists: (path) => path === "/tmp/.X11-unix/X55",
      env: () => ({}),
    });

    expect(await display.ensure("xvfb", 55)).toEqual({ kind: "xvfb", display: 55 });
    expect(started).toBe(0);
  });

  it("fails window mode immediately when DISPLAY and WAYLAND_DISPLAY are unset", async () => {
    let started = 0;
    const display = linuxDisplay({
      start: async () => {
        started++;
        return { display: 77, pid: 999, stop: () => {} };
      },
      exists: () => false,
      env: () => ({ HOME: "/h" }),
    });

    await expect(display.ensure("window")).rejects.toThrow(/DISPLAY and WAYLAND_DISPLAY.*xvfb.*headless/i);
    expect(started).toBe(0);
  });

  it("names the other modes when Xvfb is missing", async () => {
    // The real start, so the two texts can't drift apart.
    const display = linuxDisplay({
      start: () => startXvfb({ bin: "baton-nonexistent-xvfb-binary" }),
      exists: () => false,
      env: () => ({}),
    });

    await expect(display.ensure("xvfb")).rejects.toThrow(/apt install xvfb.*or switch Display mode to `headless` or `window`/);
  });
});

describe("argValue", () => {
  it("reads flags from a NUL-separated command line", () => {
    const cmd = "/usr/bin/chrome\0--user-data-dir=/home/b/profiles/p1\0--remote-debugging-port=9333\0about:blank\0";
    expect(argValue(cmd, "--user-data-dir")).toBe("/home/b/profiles/p1");
    expect(argValue(cmd, "--remote-debugging-port")).toBe("9333");
    expect(argValue(cmd, "--type")).toBeUndefined();
  });
  it("reads flags after Chrome rewrote its command line with spaces", () => {
    const cmd = "/usr/bin/chrome --user-data-dir=/home/b/profiles/p1 --remote-debugging-port=9333 --type=renderer about:blank";
    expect(argValue(cmd, "--user-data-dir")).toBe("/home/b/profiles/p1");
    expect(argValue(cmd, "--remote-debugging-port")).toBe("9333");
    expect(argValue(cmd, "--type")).toBe("renderer about:blank");
  });
  it("doesn't match a flag that only ends with the name", () => {
    expect(argValue("x\0--no-user-data-dir=1\0", "--user-data-dir")).toBeUndefined();
  });
});
