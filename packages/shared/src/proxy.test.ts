import { describe, expect, it } from "vitest";
import { formatProxy, parseBypassHost, parseProxy } from "./proxy.ts";

describe("parseProxy", () => {
  it.each([
    ["http://proxy.example.com:8080", "http://proxy.example.com:8080"],
    ["HTTPS://Proxy.Example.com:443", "https://proxy.example.com:443"],
    ["socks5://10.0.0.1:1080", "socks5://10.0.0.1:1080"],
    ["http://[2001:DB8:0:0:0:0:0:1]:3128", "http://[2001:db8::1]:3128"],
    ["http://localhost:65535", "http://localhost:65535"],
  ])("takes %s", (text, out) => expect(formatProxy(parseProxy(text))).toBe(out));

  it.each([
    "proxy.example.com:8080",
    "http://proxy.example.com",
    "http://proxy.example.com:0",
    "http://proxy.example.com:65536",
    "http://proxy.example.com:8080/",
    "http://proxy.example.com:8080/path",
    "ftp://proxy.example.com:21",
    "socks4://proxy.example.com:1080",
    "direct://",
    "http://proxy.example.com:8080;direct://",
    "http://proxy.example.com:8080,direct://",
    "http://proxy.example.com:8080 --no-proxy-server",
    " http://proxy.example.com:8080",
    "http://proxy.example.com:8080\n",
    "http://pro xy.example.com:8080",
    "http://-proxy.example.com:8080",
    "http://127.1:8080",
    "http://0x7f000001:8080",
    "http://256.0.0.1:8080",
    "http://2001:db8::1:8080",
    "http://[not-an-address]:8080",
    "http://[1::2::3]:8080",
    "http://*.example.com:8080",
  ])("refuses %j", (text) => expect(() => parseProxy(text)).toThrow(/use http/));

  it("refuses a name and password with a hint, without repeating them", () => {
    let message = "";
    try {
      parseProxy("http://acct-a:hunter22@proxy.example.com:8080");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/secret .*proxySecret/);
    expect(message).not.toContain("hunter22");
  });
});

describe("parseBypassHost", () => {
  it.each([
    ["app.example.com", "app.example.com"],
    ["*.Example.com", "*.example.com"],
    ["192.168.1.10", "192.168.1.10"],
    ["[::1]", "[::1]"],
  ])("takes %s", (text, out) => expect(parseBypassHost(text)).toBe(out));

  it.each([
    "",
    "*",
    "<local>",
    "<-loopback>",
    "app.example.com:443",
    "10.0.0.0/8",
    "a.example.com;b.example.com",
    "a.example.com, EXCLUDE *",
    ".example.com",
    "http://app.example.com",
    "*.[::1]",
    "*.168.1.1",
  ])("refuses %j", (text) => expect(() => parseBypassHost(text)).toThrow());
});
