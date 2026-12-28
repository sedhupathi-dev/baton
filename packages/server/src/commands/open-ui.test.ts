import { describe, expect, it } from "vitest";
import { isInContainer, type UiOpenerOptions, uiOpener, uiUrl } from "./open-ui.ts";

const desktop: UiOpenerOptions = {
  flag: undefined,
  env: { DISPLAY: ":0" },
  interactive: true,
  platform: "linux",
  inContainer: false,
};

const xdgOpen = { file: "xdg-open", args: [] };

describe("uiOpener", () => {
  const cases: Array<{ name: string; input: Partial<UiOpenerOptions>; expected: { file: string; args: string[] } | null }> = [
    { name: "full desktop with DISPLAY", input: {}, expected: xdgOpen },
    { name: "full desktop with WAYLAND_DISPLAY", input: { env: { WAYLAND_DISPLAY: "wayland-0" } }, expected: xdgOpen },
    { name: "--no-open disables opening", input: { flag: false }, expected: null },
    { name: "BATON_OPEN=0 disables opening", input: { env: { DISPLAY: ":0", BATON_OPEN: "0" } }, expected: null },
    { name: "--open overrides BATON_OPEN=0", input: { flag: true, env: { DISPLAY: ":0", BATON_OPEN: "0" } }, expected: xdgOpen },
    { name: "--open works without a terminal", input: { flag: true, interactive: false }, expected: xdgOpen },
    {
      name: "--open works over ssh and in CI/systemd/container when desktop exists",
      input: {
        flag: true,
        interactive: false,
        inContainer: true,
        env: { DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4", SSH_TTY: "/dev/pts/0", INVOCATION_ID: "abc", CI: "true" },
      },
      expected: xdgOpen,
    },
    { name: "--open without desktop returns null", input: { flag: true, env: {} }, expected: null },
    { name: "--open on non-Linux returns null", input: { flag: true, platform: "darwin" }, expected: null },
    { name: "non-Linux does not open", input: { platform: "darwin" }, expected: null },
    { name: "non-interactive does not open", input: { interactive: false }, expected: null },
    { name: "no DISPLAY or WAYLAND_DISPLAY does not open", input: { env: {} }, expected: null },
    { name: "empty DISPLAY and WAYLAND_DISPLAY do not open", input: { env: { DISPLAY: "", WAYLAND_DISPLAY: "" } }, expected: null },
    {
      name: "SSH_CONNECTION prevents opening",
      input: { env: { DISPLAY: ":0", SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" } },
      expected: null,
    },
    { name: "SSH_TTY prevents opening", input: { env: { DISPLAY: ":0", SSH_TTY: "/dev/pts/1" } }, expected: null },
    {
      name: "a systemd service (no terminal) does not open",
      input: { interactive: false, env: { DISPLAY: ":0", INVOCATION_ID: "unit-123" } },
      expected: null,
    },
    {
      name: "a desktop terminal that runs as a systemd user service opens",
      input: { env: { DISPLAY: ":0", INVOCATION_ID: "unit-123" } },
      expected: xdgOpen,
    },
    { name: "CI prevents opening", input: { env: { DISPLAY: ":0", CI: "1" } }, expected: null },
    { name: "container prevents opening", input: { inContainer: true }, expected: null },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(uiOpener({ ...desktop, ...c.input })).toEqual(c.expected);
    });
  }
});

describe("uiUrl", () => {
  it.each([
    ["0.0.0.0", 4700, "http://127.0.0.1:4700"],
    ["::", 4700, "http://127.0.0.1:4700"],
    ["[::]", 4700, "http://127.0.0.1:4700"],
    ["::1", 4700, "http://[::1]:4700"],
    ["[::1]", 4700, "http://[::1]:4700"],
    ["fe80::1", 4800, "http://[fe80::1]:4800"],
    ["127.0.0.1", 4700, "http://127.0.0.1:4700"],
    ["192.168.1.5", 4701, "http://192.168.1.5:4701"],
    ["localhost", 4700, "http://localhost:4700"],
  ])("formats %s:%d as %s", (host, port, expected) => {
    expect(uiUrl(host, port)).toBe(expected);
  });
});

describe("isInContainer", () => {
  it("detects /.dockerenv and /run/.containerenv", () => {
    expect(isInContainer((p) => p === "/.dockerenv")).toBe(true);
    expect(isInContainer((p) => p === "/run/.containerenv")).toBe(true);
    expect(isInContainer(() => false)).toBe(false);
  });
});
