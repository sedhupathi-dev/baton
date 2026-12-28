import { formatProxy, type ProxyAddress, parseBypassHost, parseProxy } from "@baton/shared";

/** A browser's proxy as it's put on the command line, and as it can be read back from there. */
export type AppliedProxy = { server: string; bypass: string };

export type ProxyPlan = AppliedProxy & { address: ProxyAddress; args: string[] };

/** How the resolver rules of every plan start: a command line with them got its proxy from Baton. */
export const RESOLVER_RULES_START = "MAP * ~NOTFOUND";

/**
 * Chrome's arguments for a proxy, built from the parsed parts only. Throws on a setting that can't be taken apart,
 * so that the browser doesn't open. Chrome never falls back to a direct connection from `--proxy-server`; the rest
 * closes what would go past it:
 * - host resolver rules that fail every look-up on this machine, except for the proxy and the hosts that are meant to
 *   be reached directly. Proxied names are resolved by the proxy. WebRTC would otherwise look up names here;
 * - no UDP for WebRTC, which doesn't use the proxy for it (`--force-…` is the older spelling, ignored by new Chrome);
 * - no QUIC.
 *
 * Chrome itself reaches `localhost` and loopback addresses directly, and so does this: they never leave the machine.
 */
export function proxyPlan(proxy: string, bypassHosts: readonly string[]): ProxyPlan {
  const address = parseProxy(proxy);
  const server = formatProxy(address);
  const hosts = bypassHosts.map(parseBypassHost);
  const bypass = hosts.join(";");
  // Resolver rules name an IPv6 address without its brackets.
  const bare = (host: string) => host.replace(/^\[(.*)\]$/, "$1");
  const local = ["localhost", "*.localhost", "127.0.0.1", "::1"];
  const excluded = [...new Set([...local, bare(address.host), ...hosts.map(bare)])];
  return {
    address,
    server,
    bypass,
    args: [
      `--proxy-server=${server}`,
      ...(bypass ? [`--proxy-bypass-list=${bypass}`] : []),
      `--host-resolver-rules=${[RESOLVER_RULES_START, ...excluded.map((h) => `EXCLUDE ${h}`)].join(", ")}`,
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
    ],
  };
}
