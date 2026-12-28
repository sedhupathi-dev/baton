/**
 * A profile's proxy as typed, taken apart strictly. What ends up on Chrome's command line is built from the parts
 * that come out of here, never from the text that went in.
 */

export type ProxyScheme = "http" | "https" | "socks5";
/** `host` is a lower-case name, an IPv4 address, or an IPv6 address in brackets. */
export type ProxyAddress = { scheme: ProxyScheme; host: string; port: number };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The host in the one spelling used from here on, or null when it isn't one. */
function parseHost(text: string): string | null {
  const host = text.toLowerCase();
  if (host.startsWith("[")) {
    if (!/^\[[0-9a-f:.]+\]$/.test(host)) return null;
    try {
      return new URL(`http://${host}/`).hostname;
    } catch {
      return null;
    }
  }
  if (host.length > 253) return null;
  const labels = host.split(".");
  if (!labels.every((l) => LABEL.test(l))) return null;
  // A last part that's a number makes it an address, which then has to be a whole IPv4 one: Chrome reads
  // short and hexadecimal spellings (`127.1`) as other addresses than they look like.
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1) as string)) {
    const ipv4 = labels.length === 4 && labels.every((l) => /^(?:0|[1-9]\d{0,2})$/.test(l) && Number(l) <= 255);
    return ipv4 ? host : null;
  }
  return host;
}

const HINT = "use http://, https:// or socks5:// with a host and a port, e.g. http://proxy.example.com:8080";

/** Throws with what's wrong. The message never repeats the input, which may hold a password. */
export function parseProxy(text: string): ProxyAddress {
  if (text.includes("@")) throw new Error("leave the name and password out: store them as a secret `name:password` and set proxySecret");
  const match = /^(http|https|socks5):\/\/(\[[^\]]*\]|[^:/[\]]+):(\d{1,5})$/i.exec(text);
  if (!match) throw new Error(HINT);
  const [, scheme, rawHost, rawPort] = match as unknown as [string, string, string, string];
  const host = parseHost(rawHost);
  const port = Number(rawPort);
  if (host === null || port < 1 || port > 65_535) throw new Error(HINT);
  return { scheme: scheme.toLowerCase() as ProxyScheme, host, port };
}

export const formatProxy = ({ scheme, host, port }: ProxyAddress): string => `${scheme}://${host}:${port}`;

/** One host that's reached without the proxy: a name, `*.` and a name, or an address. No ports or ranges. */
export function parseBypassHost(text: string): string {
  const wildcard = text.startsWith("*.");
  const host = parseHost(wildcard ? text.slice(2) : text);
  if (host === null || (wildcard && (host.startsWith("[") || /\.\d+$/.test(host)))) {
    throw new Error("use a host name, *.example.com, an IPv4 address or an IPv6 address in brackets, without a port");
  }
  return wildcard ? `*.${host}` : host;
}
