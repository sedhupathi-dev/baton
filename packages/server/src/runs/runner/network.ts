import type { Duration } from "@baton/sdk";

/**
 * Chrome's errors for a connection that isn't there (as Playwright reports them: `net::ERR_…`). Others, such as
 * ERR_ABORTED (a navigation replaced by another) or certificate errors, are not about the connection.
 */
const CONNECTION_ERRORS = [
  "INTERNET_DISCONNECTED",
  "NAME_NOT_RESOLVED",
  "NAME_RESOLUTION_FAILED",
  "CONNECTION_RESET",
  "CONNECTION_REFUSED",
  "CONNECTION_CLOSED",
  "CONNECTION_ABORTED",
  "CONNECTION_FAILED",
  "CONNECTION_TIMED_OUT",
  "TIMED_OUT",
  "NETWORK_CHANGED",
  "NETWORK_IO_SUSPENDED",
  "ADDRESS_UNREACHABLE",
  "EMPTY_RESPONSE",
  "SOCKET_NOT_CONNECTED",
  "PROXY_CONNECTION_FAILED",
];
const CONNECTION = new RegExp(`net::ERR_(${CONNECTION_ERRORS.join("|")})\\b`);

/**
 * What Chrome says instead for an https site behind a proxy that can't be reached from there (or that the proxy
 * answers for with an error).
 */
const PROXIED_CONNECTION = /net::ERR_TUNNEL_CONNECTION_FAILED\b/;

/** The error says the connection dropped. `proxied`: the browser goes through a proxy. */
export const isConnectionError = (message: string, proxied = false): boolean =>
  CONNECTION.test(message) || (proxied && PROXIED_CONNECTION.test(message));

/** Playwright's timeouts: a dropped connection only if the connection check fails too. */
export const isTimeout = (error: Error): boolean => error.name === "TimeoutError";

/** Where to check the connection: the `check` URL, else the automation's sites, else the site the tab was on. */
export function checkUrls(check: string | undefined, sites: readonly string[], pageUrl: string): string[] {
  if (check) return [check];
  if (sites.length > 0) return sites.map((s) => (/^https?:\/\//.test(s) ? s : `https://${s}/`));
  try {
    const url = new URL(pageUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? [url.origin] : [];
  } catch {
    return [];
  }
}

/**
 * Every URL answers with something below 500 (a 404 still means the connection works). No URLs: assumed online.
 * Asks from Node, so never for a proxied profile: that's `onlineThroughBrowser`.
 */
export async function online(urls: readonly string[], fetchFn: typeof fetch = fetch): Promise<boolean> {
  const answers = await Promise.all(
    urls.map((url) =>
      fetchFn(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) })
        .then((r) => r.status < 500)
        .catch(() => false),
    ),
  );
  return answers.every(Boolean);
}

/**
 * Checks every `pollMs` until the connection works; false when it hasn't come back within `upTo`. `wait` ends
 * early (rejecting) when the run is stopped.
 */
export async function waitForConnection({
  isOnline,
  wait,
  upTo,
  pollMs,
  now = () => Date.now(),
}: {
  isOnline: () => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  upTo: Duration;
  pollMs: number;
  now?: () => number;
}): Promise<boolean> {
  const until = now() + upTo;
  for (;;) {
    if (await isOnline()) return true;
    if (now() >= until) return false;
    await wait(Math.min(pollMs, Math.max(0, until - now())));
  }
}
