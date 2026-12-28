/**
 * Keeps tests on this machine: an outgoing connection or name look-up to anywhere else is refused and recorded, and
 * `test-setup.ts` fails the test for it. `fetch`, http, https, net and tls all connect through `net.Socket`; UDP
 * (`node:dgram`) is guarded on its own.
 *
 * Only the test's own process is covered. Child processes (run processes, `baton` started by a test, Chrome) aren't.
 */
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { hostname, networkInterfaces } from "node:os";

type State = { attempts: string[] };
const KEY = Symbol.for("baton.outside-guard");
const shared = globalThis as { [KEY]?: State };

/** This machine: loopback, `localhost`, its own name and the addresses of its interfaces. */
function isHere(host: string): boolean {
  const name = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "")
    .replace(/\.$/, "");
  const family = net.isIP(name);
  if (family === 0) return name === "localhost" || name === hostname().toLowerCase();
  const here = new net.BlockList();
  here.addSubnet("127.0.0.0", 8);
  here.addAddress("::1", "ipv6");
  // Connecting to "any address" reaches this machine.
  here.addAddress("0.0.0.0");
  here.addAddress("::", "ipv6");
  for (const i of Object.values(networkInterfaces()).flatMap((list) => list ?? []))
    here.addAddress(i.address.replace(/%.*$/, ""), i.family === "IPv6" ? "ipv6" : "ipv4");
  return here.check(name, family === 6 ? "ipv6" : "ipv4");
}

function refuse(what: string): Error {
  shared[KEY]?.attempts.push(what);
  return new Error(`Tests stay on this machine: ${what} was refused (scripts/outside-guard.ts)`);
}

/** The host a `Socket.connect` call goes to; null for a socket file. */
function hostOf(args: unknown[]): string | null {
  // `net.connect` and friends pass their arguments on as one array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null) {
    const o = first as { path?: string; host?: string };
    return o.path ? null : o.host || "localhost";
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return null;
  return typeof args[1] === "string" && args[1] !== "" ? args[1] : "localhost";
}

type Fn = (...args: unknown[]) => unknown;

function guardSockets(): void {
  const proto = net.Socket.prototype as unknown as { connect: Fn };
  const connect = proto.connect;
  proto.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (host === null || isHere(host)) return connect.apply(this, args);
    const error = refuse(`a connection to ${host}`);
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

function guardDatagrams(): void {
  const proto = dgram.Socket.prototype as unknown as { connect: Fn; send: Fn };
  const { connect, send } = proto;
  const blocked = (host: string, args: unknown[]) => {
    const error = refuse(`a datagram to ${host}`);
    const callback = args.at(-1);
    if (typeof callback === "function") process.nextTick(callback as (e: Error) => void, error);
  };
  proto.connect = function (this: dgram.Socket, ...args: unknown[]) {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    return isHere(host) ? connect.apply(this, args) : blocked(host, args);
  };
  proto.send = function (this: dgram.Socket, ...args: unknown[]) {
    // The only text after the data is the address; a connected socket is given none.
    const host = args.slice(1).find((a) => typeof a === "string") ?? "localhost";
    return isHere(host) ? send.apply(this, args) : blocked(host, args);
  };
}

function guardLookups(target: object, promised: boolean): void {
  const methods = target as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(target)) {
    const real = methods[name];
    if (typeof real !== "function" || !/^(lookup|lookupService|reverse|resolve.*)$/.test(name)) continue;
    const guarded = function (this: unknown, ...args: unknown[]) {
      const host = String(args[0]);
      // Looking up an address as written asks nobody.
      if (isHere(host) || (name === "lookup" && net.isIP(host) !== 0)) return (real as Fn).apply(this, args);
      const error = refuse(`a name look-up of ${host}`);
      if (promised) return Promise.reject(error);
      const callback = args.at(-1) as (e: Error) => void;
      process.nextTick(callback, error);
      return {};
    };
    // What `util.promisify` reads from the original.
    for (const symbol of Object.getOwnPropertySymbols(real))
      Object.defineProperty(guarded, symbol, Object.getOwnPropertyDescriptor(real, symbol) as PropertyDescriptor);
    methods[name] = guarded;
  }
}

/** Installs the guard, once for each test process. */
export function guardOutside(): void {
  if (shared[KEY]) return;
  shared[KEY] = { attempts: [] };
  guardSockets();
  guardDatagrams();
  guardLookups(dns, false);
  guardLookups(dns.Resolver.prototype, false);
  guardLookups(dns.promises, true);
  guardLookups(dns.promises.Resolver.prototype, true);
  // So that `import { lookup } from "node:dns"` gets the guarded one too.
  syncBuiltinESMExports();
}

/** What was refused since the last call. */
export const takeAttempts = (): string[] => shared[KEY]?.attempts.splice(0) ?? [];

/** Throws if something was refused, also where the code that tried swallowed the error. */
export function assertStayedHere(): void {
  const attempts = takeAttempts();
  if (attempts.length > 0)
    throw new Error(`A test tried to leave this machine: ${[...new Set(attempts)].join(", ")}. Use a server on 127.0.0.1.`);
}
