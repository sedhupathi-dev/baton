/**
 * Who a request is from. The only place that reads `Host` and `X-Forwarded-*`, and it does nothing else: the socket's
 * address, the headers and the config go in, the answer comes out.
 */
import { isIP } from "node:net";
import { isLanAddress, isLoopbackAddress, normalizeAddress, rangeMatcher } from "./network.ts";

export type SourceConfig = {
  /** Exact addresses or CIDR ranges of reverse proxies whose `X-Forwarded-*` headers are believed. */
  trustedProxies: readonly string[];
  /** The address people use from outside, e.g. `https://baton.example.com`. */
  publicUrl: string | undefined;
  /** The names this machine goes by. */
  machineNames: readonly string[];
};

/**
 * `socket`: the local socket, only the machine's owner can open it. `local`, `lan`, `outside`: over the network, by
 * where the client is. `https` and `proxied` are only ever true on the word of a trusted proxy.
 */
export type RequestSource =
  | {
      kind: "socket" | "local" | "lan" | "outside";
      address: string;
      https: boolean;
      proxied: boolean;
      /** The host the client asked for. */
      host: string | undefined;
      /** What a browser's `Origin` has to be. Undefined: compare its host with `host`. */
      origin: string | undefined;
    }
  | { kind: "refused"; reason: string };

/** A request that was let in. */
export type AcceptedSource = Exclude<RequestSource, { kind: "refused" }>;

export const NOT_FROM_HERE = "baton only answers this machine and the local network";

type Header = (name: string) => string | undefined;

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");

/** `host` or `host:port`, split and in lower case; null for anything else. */
function parseHost(host: string): { name: string; port: string } | null {
  const m = host.toLowerCase().match(/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/);
  if (!m?.[1]) return null;
  return { name: m[1].replace(/\.$/, ""), port: m[2] ?? "" };
}

/** Whether a name in `Host` is one baton goes by. Otherwise a page elsewhere could point its own name at baton. */
function isKnownHost(host: string, config: SourceConfig): boolean {
  const parsed = parseHost(host);
  if (!parsed) return false;
  const { name } = parsed;
  if (name.startsWith("[") ? isIP(name.slice(1, -1)) === 6 : isIP(name) === 4) return true;
  if (name === "localhost") return true;
  if (config.publicUrl && name === new URL(config.publicUrl).hostname) return true;
  return config.machineNames.some((machine) => {
    const full = machine.toLowerCase().replace(/\.$/, "");
    const short = full.split(".")[0];
    return name === full || name === short || name === `${short}.local`;
  });
}

/** Whether `host`, asked for over https, is `publicUrl`'s host and port. */
function isPublicHost(host: string, publicUrl: string): boolean {
  const parsed = parseHost(host);
  const url = new URL(publicUrl);
  return !!parsed && parsed.name === url.hostname && (parsed.port || "443") === (url.port || "443");
}

const unknownHost = (host: string) =>
  `baton doesn't know the name ${JSON.stringify(host.slice(0, 100))}: use the machine's address or name, or set publicUrl in server.json`;

const refused = (reason: string): RequestSource => ({ kind: "refused", reason });

const kindOf = (address: string) => (isLoopbackAddress(address) ? "local" : isLanAddress(address) ? "lan" : "outside");

/**
 * `socket` is the other end of the TCP connection, or `"unix"` for the local socket. Headers from anyone who isn't a
 * trusted proxy change nothing.
 */
export function requestSource(socket: string | undefined, header: Header, config: SourceConfig): RequestSource {
  const host = header("host");
  if (socket === "unix") return { kind: "socket", address: "local", https: false, proxied: false, host, origin: undefined };
  const peer = normalizeAddress(socket);
  if (peer === null) return refused(NOT_FROM_HERE);
  const trusted = rangeMatcher(config.trustedProxies);
  const forwardedFor = list(header("x-forwarded-for"));
  const proto = list(header("x-forwarded-proto")).at(-1)?.toLowerCase();
  const forwardedHost = list(header("x-forwarded-host")).at(-1);

  const direct = (): RequestSource => {
    const kind = kindOf(peer);
    if (kind === "outside") return refused(NOT_FROM_HERE);
    if (host !== undefined && !isKnownHost(host, config)) return refused(unknownHost(host));
    return { kind, address: peer, https: false, proxied: false, host, origin: undefined };
  };
  if (!trusted(peer)) return direct();

  if (forwardedFor.length === 0) {
    // The proxy's machine itself, unless the request was evidently forwarded: then nobody knows for whom.
    const forwarded = proto !== undefined || forwardedHost !== undefined;
    const publicName = !!host && !!config.publicUrl && parseHost(host)?.name === new URL(config.publicUrl).hostname;
    if (forwarded || publicName) return refused("the proxy didn't say whom the request is for: it has to set X-Forwarded-For");
    return direct();
  }

  // Each proxy adds the address it was called from, so read from the right until one that isn't a proxy of ours.
  let client = peer;
  for (let i = forwardedFor.length - 1; i >= 0; i--) {
    const address = normalizeAddress(forwardedFor[i]);
    if (address === null) return refused("the proxy sent an X-Forwarded-For that isn't a list of addresses");
    client = address;
    if (!trusted(address)) break;
  }

  const https = proto === "https";
  const asked = forwardedHost ?? host;
  const kind = kindOf(client);
  if (kind === "outside") {
    if (!config.publicUrl?.startsWith("https://")) return refused(`${NOT_FROM_HERE}: set publicUrl to an https address in server.json`);
    if (!https) return refused("from outside the local network baton only answers over https");
    if (!asked || !isPublicHost(asked, config.publicUrl)) return refused(`from outside the local network use ${config.publicUrl}`);
  } else if (asked !== undefined && !isKnownHost(asked, config)) {
    return refused(unknownHost(asked));
  }
  const origin =
    https && asked && config.publicUrl && isPublicHost(asked, config.publicUrl)
      ? new URL(config.publicUrl).origin
      : asked
        ? originOf(`${https ? "https" : "http"}://${asked}`)
        : undefined;
  return { kind, address: client, https, proxied: true, host: asked, origin };
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** Whether a page at `origin` (a browser's `Origin` header) is baton's own page for this request. */
export function originAllowed(source: AcceptedSource, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return source.origin === undefined ? url.host === source.host : url.origin === source.origin;
}
