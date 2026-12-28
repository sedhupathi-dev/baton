import { describe, expect, it } from "vitest";
import { normalizeAddress, parseRange, rangeMatcher } from "./network.ts";
import { originAllowed, requestSource, type SourceConfig } from "./request-source.ts";

const CONFIG: SourceConfig = {
  trustedProxies: ["192.168.1.2", "10.9.0.0/16", "fd00:1::/64"],
  publicUrl: "https://baton.example.com",
  machineNames: ["box.home.arpa"],
};

const LOCAL = "127.0.0.1";
const LAN = "192.168.1.50";
const PROXY = "192.168.1.2";
const NET = "203.0.113.7";

const ask = (socket: string | undefined, headers: Record<string, string> = {}, config: SourceConfig = CONFIG) =>
  requestSource(socket, (name) => headers[name], config);

/** `local https 192.0.2.1` (kind, scheme, client), or `refused`. */
const summary = (r: ReturnType<typeof requestSource>) =>
  r.kind === "refused" ? "refused" : `${r.kind} ${r.https ? "https" : "http"} ${r.address}`;

const PUBLIC = "baton.example.com";
const OTHER = "evil.example.net";
const IP = "192.168.1.10:4700";

/** Sent by the proxy: whom for, over what, and for which name. */
const via = (client: string, proto: "http" | "https", host: string) => ({
  "x-forwarded-for": client,
  "x-forwarded-proto": proto,
  "x-forwarded-host": host,
  host,
});

describe("socket address × https × host", () => {
  // Without a proxy there is no https; a client that claims it (forged headers) is not believed.
  it.each`
    socket   | claims     | host      | result
    ${LOCAL} | ${"http"}  | ${IP}     | ${`local http ${LOCAL}`}
    ${LOCAL} | ${"http"}  | ${PUBLIC} | ${`local http ${LOCAL}`}
    ${LOCAL} | ${"http"}  | ${OTHER}  | ${"refused"}
    ${LOCAL} | ${"https"} | ${IP}     | ${`local http ${LOCAL}`}
    ${LOCAL} | ${"https"} | ${PUBLIC} | ${`local http ${LOCAL}`}
    ${LOCAL} | ${"https"} | ${OTHER}  | ${"refused"}
    ${LAN}   | ${"http"}  | ${IP}     | ${`lan http ${LAN}`}
    ${LAN}   | ${"http"}  | ${PUBLIC} | ${`lan http ${LAN}`}
    ${LAN}   | ${"http"}  | ${OTHER}  | ${"refused"}
    ${LAN}   | ${"https"} | ${IP}     | ${`lan http ${LAN}`}
    ${LAN}   | ${"https"} | ${PUBLIC} | ${`lan http ${LAN}`}
    ${LAN}   | ${"https"} | ${OTHER}  | ${"refused"}
    ${NET}   | ${"http"}  | ${IP}     | ${"refused"}
    ${NET}   | ${"http"}  | ${PUBLIC} | ${"refused"}
    ${NET}   | ${"http"}  | ${OTHER}  | ${"refused"}
    ${NET}   | ${"https"} | ${IP}     | ${"refused"}
    ${NET}   | ${"https"} | ${PUBLIC} | ${"refused"}
    ${NET}   | ${"https"} | ${OTHER}  | ${"refused"}
  `("from $socket, claiming $claims, for $host: $result", ({ socket, claims, host, result }) => {
    const headers = claims === "https" ? { ...via("10.0.0.1", "https", PUBLIC), host } : { host };
    expect(summary(ask(socket, headers))).toBe(result);
  });

  it.each`
    client         | proto      | host      | result
    ${"127.0.0.1"} | ${"http"}  | ${IP}     | ${"local http 127.0.0.1"}
    ${"127.0.0.1"} | ${"http"}  | ${PUBLIC} | ${"local http 127.0.0.1"}
    ${"127.0.0.1"} | ${"http"}  | ${OTHER}  | ${"refused"}
    ${"127.0.0.1"} | ${"https"} | ${IP}     | ${"local https 127.0.0.1"}
    ${"127.0.0.1"} | ${"https"} | ${PUBLIC} | ${"local https 127.0.0.1"}
    ${"127.0.0.1"} | ${"https"} | ${OTHER}  | ${"refused"}
    ${LAN}         | ${"http"}  | ${IP}     | ${`lan http ${LAN}`}
    ${LAN}         | ${"http"}  | ${PUBLIC} | ${`lan http ${LAN}`}
    ${LAN}         | ${"http"}  | ${OTHER}  | ${"refused"}
    ${LAN}         | ${"https"} | ${IP}     | ${`lan https ${LAN}`}
    ${LAN}         | ${"https"} | ${PUBLIC} | ${`lan https ${LAN}`}
    ${LAN}         | ${"https"} | ${OTHER}  | ${"refused"}
    ${NET}         | ${"http"}  | ${IP}     | ${"refused"}
    ${NET}         | ${"http"}  | ${PUBLIC} | ${"refused"}
    ${NET}         | ${"http"}  | ${OTHER}  | ${"refused"}
    ${NET}         | ${"https"} | ${IP}     | ${"refused"}
    ${NET}         | ${"https"} | ${PUBLIC} | ${`outside https ${NET}`}
    ${NET}         | ${"https"} | ${OTHER}  | ${"refused"}
  `("through the proxy for $client over $proto, for $host: $result", ({ client, proto, host, result }) => {
    expect(summary(ask(PROXY, via(client, proto, host)))).toBe(result);
  });

  it("takes the local socket as the owner, whatever the headers say", () => {
    expect(summary(ask("unix", via(NET, "https", OTHER)))).toBe("socket http local");
  });
});

describe("X-Forwarded-For", () => {
  const xff = (value: string, socket = PROXY) => summary(ask(socket, { ...via(value, "https", PUBLIC) }));

  it.each`
    value                                    | result
    ${`198.51.100.1, ${NET}`}                | ${`outside https ${NET}`}
    ${`127.0.0.1, ${NET}`}                   | ${`outside https ${NET}`}
    ${`${LAN}, ${NET}`}                      | ${`outside https ${NET}`}
    ${`not an address, ${NET}`}              | ${`outside https ${NET}`}
    ${`${NET}, 10.9.0.4`}                    | ${`outside https ${NET}`}
    ${`6.6.6.6, ${NET}, 10.9.3.3, ${PROXY}`} | ${`outside https ${NET}`}
    ${`${NET}:5123`}                         | ${`outside https ${NET}`}
    ${"2001:db8::7"}                         | ${"outside https 2001:db8::7"}
    ${"[2001:DB8:0::7]:443"}                 | ${"outside https 2001:db8::7"}
    ${`::ffff:${NET}`}                       | ${`outside https ${NET}`}
    ${`::ffff:${LAN}`}                       | ${`lan https ${LAN}`}
    ${"::ffff:c0a8:0132"}                    | ${"lan https 192.168.1.50"}
    ${"0:0:0:0:0:0:0:1"}                     | ${"local https ::1"}
    ${"10.9.0.4, 10.9.0.5"}                  | ${"lan https 10.9.0.4"}
    ${`${NET}, unknown`}                     | ${"refused"}
    ${`${NET}, `}                            | ${`outside https ${NET}`}
  `("$value → $result", ({ value, result }) => {
    expect(xff(value)).toBe(result);
  });

  it("reads it from a proxy written as IPv4-mapped IPv6 or in an IPv6 range", () => {
    expect(xff(NET, `::ffff:${PROXY}`)).toBe(`outside https ${NET}`);
    expect(xff(NET, "fd00:1::5")).toBe(`outside https ${NET}`);
  });

  it("ignores it when no proxy is configured", () => {
    const none = { ...CONFIG, trustedProxies: [] };
    expect(summary(ask(PROXY, via(NET, "https", PUBLIC), none))).toBe(`lan http ${PROXY}`);
  });

  it("refuses a forwarded request that doesn't say for whom", () => {
    expect(summary(ask(PROXY, { "x-forwarded-proto": "https", host: PUBLIC }))).toBe("refused");
    expect(summary(ask(PROXY, { "x-forwarded-host": PUBLIC, host: IP }))).toBe("refused");
    expect(summary(ask(PROXY, { host: PUBLIC }))).toBe("refused");
    expect(summary(ask(PROXY, { host: IP }))).toBe(`lan http ${PROXY}`);
  });

  it("believes the last X-Forwarded-Proto and -Host, the ones the nearest proxy added", () => {
    const headers = via(NET, "https", PUBLIC);
    expect(ask(PROXY, { ...headers, "x-forwarded-proto": "https, http" }).kind).toBe("refused");
    expect(ask(PROXY, { ...headers, "x-forwarded-proto": "http, https" }).kind).toBe("outside");
    expect(ask(PROXY, { ...headers, "x-forwarded-host": `${PUBLIC}, ${OTHER}` }).kind).toBe("refused");
  });
});

describe("Host", () => {
  it.each(["localhost", "LocalHost:4700", "127.0.0.1:4700", "[::1]:4700", "10.1.2.3", "box", "box.local:4700", "BOX.home.arpa.", PUBLIC])(
    "knows %s",
    (host) => {
      expect(ask(LAN, { host }).kind).toBe("lan");
    },
  );

  it.each([
    OTHER,
    "box.example.net",
    "baton.example.com.evil.example.net",
    "127.0.0.1.example.net",
    "evil@localhost",
    "localhost/path",
    "1.2.3.999",
    "",
  ])("doesn't know %j", (host) => {
    expect(ask(LAN, { host })).toMatchObject({ kind: "refused" });
  });

  it("uses the proxy's Host when there is no X-Forwarded-Host, and wants publicUrl's port", () => {
    const headers = { "x-forwarded-for": NET, "x-forwarded-proto": "https" };
    expect(ask(PROXY, { ...headers, host: PUBLIC }).kind).toBe("outside");
    expect(ask(PROXY, { ...headers, host: `${PUBLIC}:443` }).kind).toBe("outside");
    expect(ask(PROXY, { ...headers, host: `${PUBLIC}:8443` }).kind).toBe("refused");
    expect(ask(PROXY, { ...headers, host: `${PUBLIC}:8443` }, { ...CONFIG, publicUrl: `https://${PUBLIC}:8443` }).kind).toBe("outside");
  });

  it("lets nobody in from outside without an https publicUrl", () => {
    for (const publicUrl of [undefined, `http://${PUBLIC}`])
      expect(ask(PROXY, via(NET, "https", PUBLIC), { ...CONFIG, publicUrl }).kind).toBe("refused");
  });
});

describe("originAllowed", () => {
  const allowed = (socket: string, headers: Record<string, string>, origin: string) => {
    const source = ask(socket, headers);
    return source.kind !== "refused" && originAllowed(source, origin);
  };

  it("compares hosts without a proxy", () => {
    expect(allowed(LAN, { host: IP }, `http://${IP}`)).toBe(true);
    expect(allowed(LAN, { host: IP }, `http://${PUBLIC}`)).toBe(false);
    expect(allowed(LAN, { host: IP }, "null")).toBe(false);
  });

  it("compares with publicUrl through the proxy, scheme included", () => {
    const headers = via(NET, "https", `${PUBLIC}:443`);
    expect(allowed(PROXY, headers, `https://${PUBLIC}`)).toBe(true);
    expect(allowed(PROXY, headers, `http://${PUBLIC}`)).toBe(false);
    expect(allowed(PROXY, headers, `https://${OTHER}`)).toBe(false);
  });
});

describe("addresses and ranges", () => {
  it("writes an address one way", () => {
    expect(normalizeAddress("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeAddress("[]")).toBeNull();
    expect(normalizeAddress("host:80")).toBeNull();
  });

  it("reads exact addresses and ranges, and nothing else", () => {
    expect(parseRange("10.0.0.0/8")).toEqual({ address: "10.0.0.0", bits: 8 });
    expect(parseRange("fd00::1")).toEqual({ address: "fd00::1", bits: 128 });
    for (const bad of ["10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/8", "proxy", "10.0.0.1:80", "::ffff:10.0.0.0/104"])
      expect(parseRange(bad)).toBeNull();
    expect(rangeMatcher(["::ffff:10.0.0.1"])("10.0.0.1")).toBe(true);
  });
});
