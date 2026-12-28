/** The address a takeover link starts with. Never taken from a request: its `Host` header is whatever was sent. */
import { networkInterfaces } from "node:os";

const WILDCARDS = new Set(["0.0.0.0", "[::]"]);

/** The first address of this machine on a network, to stand in for "every address". */
function lanAddress(): string {
  const found = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && !i.internal && i.family === "IPv4");
  return found?.address ?? "127.0.0.1";
}

export function linkBase(publicUrl: string | undefined, listening: string, own: () => string = lanAddress): string {
  if (publicUrl !== undefined) return publicUrl;
  const url = new URL(listening);
  if (WILDCARDS.has(url.hostname)) url.hostname = own();
  return url.origin;
}
