import { describe, expect, it } from "vitest";
import type { ProcessTable } from "../os/process-table.ts";
import { procProcesses } from "./processes.ts";
import { proxyPlan } from "./proxy.ts";

describe("proxyPlan", () => {
  it("builds Chrome's arguments from the parsed parts", () => {
    expect(proxyPlan("HTTP://Proxy.Example.com:8080", []).args).toEqual([
      "--proxy-server=http://proxy.example.com:8080",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1, EXCLUDE proxy.example.com",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
    ]);
  });

  it("lets the bypassed hosts, and no others, be looked up here", () => {
    const plan = proxyPlan("socks5://[2001:db8::1]:1080", ["App.Example.com", "*.example.net", "[::2]", "10.0.0.5"]);
    expect(plan.bypass).toBe("app.example.com;*.example.net;[::2];10.0.0.5");
    expect(plan.args[1]).toBe("--proxy-bypass-list=app.example.com;*.example.net;[::2];10.0.0.5");
    expect(plan.args[2]).toContain("EXCLUDE 2001:db8::1, EXCLUDE app.example.com, EXCLUDE *.example.net, EXCLUDE ::2, EXCLUDE 10.0.0.5");
  });

  it("never turns the loopback bypass off or adds a direct fallback", () => {
    for (const bad of ["<-loopback>", "a.example.com;direct://", "*"]) {
      expect(() => proxyPlan("http://proxy.example.com:8080", [bad])).toThrow();
    }
    expect(() => proxyPlan("http://proxy.example.com:8080,direct://", [])).toThrow();
  });
});

describe("the proxy read from a browser's command line", () => {
  /** As Chrome rewrites it: one string, with spaces between the arguments. */
  const read = (args: readonly string[]) =>
    procProcesses("/tmp/profiles", { cmdline: async () => ["chrome", ...args].join(" ") } as unknown as ProcessTable).proxyOf(2);

  it("says whether Baton put it there", async () => {
    const { server, bypass, args } = proxyPlan("http://proxy.example.com:8080", ["app.example.com"]);
    expect(await read(args)).toEqual({ server, bypass, fromBaton: true });
    expect(await read(["--proxy-server=http://own.example.com:3128"])).toMatchObject({ fromBaton: false });
    expect(await read(["--proxy-server=http://own.example.com:3128", "--host-resolver-rules=MAP app.example.com 127.0.0.1"])).toMatchObject(
      {
        fromBaton: false,
      },
    );
  });

  it("finds Baton's resolver rules behind those of the browser command", async () => {
    const { args } = proxyPlan("http://proxy.example.com:8080", []);
    expect(await read(["--host-resolver-rules=MAP app.example.com 127.0.0.1", ...args])).toMatchObject({ fromBaton: true });
  });

  it("goes by the last proxy and bypass list, as Chrome does", async () => {
    const { args } = proxyPlan("http://proxy.example.com:8080", ["app.example.com"]);
    const own = ["--proxy-server=http://own.example.com:3128", "--proxy-bypass-list=*.example.net"];
    expect(await read([...args, ...own])).toMatchObject({ server: "http://own.example.com:3128", bypass: "*.example.net" });
  });
});
