import { BlockList, isIP } from "node:net";

/**
 * One way of writing an IP address: lower case, without brackets, port or zone, IPv6 compressed, and IPv4-mapped IPv6
 * as plain IPv4. Null when it isn't an address. Ports are accepted as `1.2.3.4:80` and `[::1]:80`.
 */
export function normalizeAddress(text: string | undefined): string | null {
  if (!text) return null;
  let ip = text.trim().toLowerCase();
  const bracketed = ip.match(/^\[([^\]]*)\](?::\d{1,5})?$/);
  if (bracketed) ip = bracketed[1] ?? "";
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(ip)) ip = ip.slice(0, ip.indexOf(":"));
  ip = ip.replace(/%.*$/, "");
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || bracketed?.[1] === "") return null;
  const compressed = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = compressed.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!mapped) return compressed;
  const [high, low] = [Number.parseInt(mapped[1] ?? "", 16), Number.parseInt(mapped[2] ?? "", 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

const familyOf = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");

/** An exact address or a CIDR range (`10.0.0.5`, `10.0.0.0/8`, `fd00::/8`), split up; null when it is neither. */
export function parseRange(text: string): { address: string; bits: number } | null {
  const [ip, bits, ...rest] = text.split("/");
  const address = normalizeAddress(ip);
  if (address === null || rest.length > 0 || isIP(ip ?? "") === 0) return null;
  const full = isIP(address) === 6 ? 128 : 32;
  if (bits === undefined) return { address, bits: full };
  // A mapped address was written as IPv6 but is kept as IPv4: its prefix no longer means the same.
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > full || isIP(address) !== isIP(ip ?? "")) return null;
  return { address, bits: Number(bits) };
}

/** Whether an address is in one of the ranges. Entries that aren't ranges match nothing. */
export function rangeMatcher(ranges: readonly string[]): (address: string) => boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const parsed = parseRange(range);
    if (parsed) list.addSubnet(parsed.address, parsed.bits, familyOf(parsed.address));
  }
  return (address) => {
    const ip = normalizeAddress(address);
    return ip !== null && list.check(ip, familyOf(ip));
  };
}

const isLoopbackRange = rangeMatcher(["127.0.0.0/8", "::1"]);
const isPrivateRange = rangeMatcher(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);

/** True for this machine's own addresses: 127/8 and ::1. */
export const isLoopbackAddress = (address: string | undefined): boolean => !!address && isLoopbackRange(address);

/**
 * True for this machine and private LAN addresses: 127/8, 10/8, 172.16/12, 192.168/16 (also IPv4-mapped IPv6) and
 * ::1. Anyone else is let in only through a trusted proxy (see request-source.ts).
 */
export const isLanAddress = (address: string | undefined): boolean => !!address && (isLoopbackRange(address) || isPrivateRange(address));
