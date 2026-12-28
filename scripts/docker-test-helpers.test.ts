import { describe, expect, it } from "vitest";
import { checkChromeSandbox, detectContainerRuntime, nonLoopbackAddresses, parseProcStatusField } from "./docker-test-helpers.ts";

describe("detectContainerRuntime", () => {
  it("prefers docker with docker compose when both are available", () => {
    const runtime = detectContainerRuntime(() => true);
    expect(runtime).toEqual({ engine: "docker", compose: ["docker", "compose"] });
  });

  it("falls back to podman with podman-compose when docker is absent", () => {
    const runtime = detectContainerRuntime((cmd) => cmd === "podman" || cmd === "podman-compose");
    expect(runtime).toEqual({ engine: "podman", compose: ["podman-compose"] });
  });

  it("falls back to podman when docker exists without docker compose", () => {
    const runtime = detectContainerRuntime((cmd, args) => {
      if (cmd === "docker" && args[0] === "--version") return true;
      if (cmd === "docker" && args[0] === "compose") return false;
      return cmd === "podman" || cmd === "podman-compose";
    });
    expect(runtime).toEqual({ engine: "podman", compose: ["podman-compose"] });
  });

  it("reports missing docker compose when only docker exists", () => {
    expect(() => detectContainerRuntime((cmd, args) => cmd === "docker" && args[0] === "--version")).toThrow(/docker compose/);
  });

  it("reports missing podman-compose when only podman exists", () => {
    expect(() => detectContainerRuntime((cmd) => cmd === "podman")).toThrow(/podman-compose/);
  });

  it("reports missing runtime when neither docker nor podman exists", () => {
    expect(() => detectContainerRuntime(() => false)).toThrow(/no container runtime found/);
  });
});

describe("parseProcStatusField", () => {
  it("extracts tab-separated fields", () => {
    const status = "Name:\tchromium\nUid:\t1000\t1000\t1000\t1000\nNSpid:\t170\t25\t1\nSeccomp:\t2\n";
    expect(parseProcStatusField(status, "Uid")).toEqual(["1000", "1000", "1000", "1000"]);
    expect(parseProcStatusField(status, "NSpid")).toEqual(["170", "25", "1"]);
    expect(parseProcStatusField(status, "Seccomp")).toEqual(["2"]);
    expect(parseProcStatusField(status, "Missing")).toBeNull();
  });
});

describe("checkChromeSandbox", () => {
  const pid1 = {
    pid: 1,
    cmdline: "/usr/bin/tini -- baton serve",
    status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n",
  };
  const browserProc = {
    pid: 54,
    cmdline: "/usr/lib/chromium/chromium --user-data-dir=/data/profiles/p1",
    status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t54\nSeccomp:\t2\nSeccomp_filters:\t1\n",
  };
  const sandboxedRenderer = {
    pid: 170,
    cmdline: "/usr/lib/chromium/chromium --type=renderer --lang=en-US",
    status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t170\t25\t1\nSeccomp:\t2\nSeccomp_filters:\t2\n",
  };

  it("passes when Chromium runs as non-root and renderers have more seccomp filters than PID 1 + child PID namespace", () => {
    expect(checkChromeSandbox([pid1, browserProc, sandboxedRenderer])).toEqual({
      ok: true,
      rendererCount: 1,
      sandboxedRenderers: 1,
      pid1SeccompFilters: 1,
      minRendererSeccompFilters: 2,
    });
  });

  it("fails when renderer has the same Seccomp_filters count as PID 1 (container filter only)", () => {
    expect(() =>
      checkChromeSandbox([
        pid1,
        browserProc,
        { ...sandboxedRenderer, status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t170\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n" },
      ]),
    ).toThrow(/did not add its own seccomp filter/);
  });

  it("fails when PID 1 is missing from /proc entries", () => {
    expect(() => checkChromeSandbox([browserProc, sandboxedRenderer])).toThrow(/PID 1/);
  });

  it("fails when --no-sandbox is present", () => {
    expect(() =>
      checkChromeSandbox([pid1, { ...browserProc, cmdline: "/usr/lib/chromium/chromium --no-sandbox" }, sandboxedRenderer]),
    ).toThrow(/--no-sandbox/);
  });

  it("fails when a Chromium process runs as root", () => {
    expect(() => checkChromeSandbox([pid1, { ...browserProc, status: "Uid:\t0\t0\t0\t0\n" }, sandboxedRenderer])).toThrow(/root/);
  });

  it("fails when renderer has Seccomp disabled", () => {
    expect(() =>
      checkChromeSandbox([
        pid1,
        browserProc,
        { ...sandboxedRenderer, status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t170\t1\nSeccomp:\t0\nSeccomp_filters:\t0\n" },
      ]),
    ).toThrow(/seccomp/i);
  });

  it("fails when renderer has no nested PID namespace", () => {
    expect(() =>
      checkChromeSandbox([
        pid1,
        browserProc,
        { ...sandboxedRenderer, status: "Uid:\t1000\t1000\t1000\t1000\nNSpid:\t170\nSeccomp:\t2\nSeccomp_filters:\t2\n" },
      ]),
    ).toThrow(/PID namespace/);
  });

  it("fails when no renderer process exists", () => {
    expect(() => checkChromeSandbox([pid1, browserProc])).toThrow(/renderer/);
  });
});

describe("nonLoopbackAddresses", () => {
  it("returns deduplicated non-loopback IPv4 and global IPv6 addresses, skipping link-local", () => {
    const result = nonLoopbackAddresses({
      lo: [
        { address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" },
        { address: "::1", netmask: "ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: true, cidr: "::1/128", scopeid: 0 },
      ],
      eth0: [
        {
          address: "192.0.2.10",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.0.2.10/32",
        },
        {
          address: "fe80::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "fe80::1/64",
          scopeid: 2,
        },
        {
          address: "fd7a:115c::1",
          netmask: "ffff::",
          family: "IPv6",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "fd7a:115c::1/128",
          scopeid: 0,
        },
      ],
    });
    expect(result).toEqual({ ipv4: ["192.0.2.10"], ipv6: ["fd7a:115c::1"] });
  });
});
