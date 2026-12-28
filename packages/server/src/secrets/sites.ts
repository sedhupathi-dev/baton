import { isLanAddress } from "../http/network.ts";

export type ParsedSitePattern = {
  protocol: "http:" | "https:";
  /** Normalized hostname (lowercased, punycode, no trailing dot, no `*.` prefix). */
  host: string;
  wildcard: boolean;
  /** Effective port as string ("443", "80", or explicit). */
  port: string;
  /** Canonical string form stored in the database. */
  normalized: string;
  /** Non-null when `http:` is used for a local/private address. */
  warning: string | null;
};

export class InvalidSiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSiteError";
  }
}

const WILDCARD_SENTINEL = "baton-wildcard-label";

function stripTrailingDot(host: string): string {
  if (host.endsWith("..")) throw new InvalidSiteError("site hostname has an invalid trailing dot");
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

function unbracketIpv6(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isLocalOrPrivateHost(host: string): boolean {
  if (host === "localhost") return true;
  return isLanAddress(unbracketIpv6(host));
}

function isIpLiteral(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function effectivePort(protocol: "http:" | "https:", port: string): string {
  if (port) return port;
  return protocol === "https:" ? "443" : "80";
}

function formatOrigin(protocol: "http:" | "https:", host: string, wildcard: boolean, port: string): string {
  const isDefault = (protocol === "https:" && port === "443") || (protocol === "http:" && port === "80");
  const portPart = isDefault ? "" : `:${port}`;
  return `${protocol}//${wildcard ? "*." : ""}${host}${portPart}`;
}

/**
 * Parses and validates a site origin pattern such as `https://app.example.com`, `https://*.example.com`,
 * or `http://127.0.0.1:8080` (http is allowed only for localhost and private LAN addresses, with a warning).
 */
export function parseSitePattern(raw: string): ParsedSitePattern {
  if (typeof raw !== "string" || raw.trim() !== raw || raw.length === 0) {
    throw new InvalidSiteError("site must be a non-empty origin like https://app.example.com");
  }
  const schemeMatch = /^(https?):\/\//i.exec(raw);
  if (!schemeMatch) {
    throw new InvalidSiteError("site must start with https:// (or http:// for local and private addresses)");
  }

  const afterScheme = raw.slice(schemeMatch[0].length);
  const wildcard = afterScheme.startsWith("*.");
  const toParse = wildcard ? `${schemeMatch[0]}${WILDCARD_SENTINEL}.${afterScheme.slice(2)}` : raw;

  let url: URL;
  try {
    url = new URL(toParse);
  } catch {
    throw new InvalidSiteError("site is not a valid origin URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new InvalidSiteError("site must use https:// or http://");
  }
  if (url.username !== "" || url.password !== "") {
    throw new InvalidSiteError("site must not include user info");
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new InvalidSiteError("site must be an origin without a path, query, or fragment");
  }
  // Reject a trailing slash if the caller passed a path like `https://app.example.com/`.
  // Check raw without scheme: if there's any `/`, reject.
  if (afterScheme.includes("/")) {
    throw new InvalidSiteError("site must be an origin without a path");
  }

  let host = stripTrailingDot(url.hostname.toLowerCase());
  if (!host) throw new InvalidSiteError("site must include a host");

  if (wildcard) {
    const prefix = `${WILDCARD_SENTINEL}.`;
    if (!host.startsWith(prefix)) {
      throw new InvalidSiteError("invalid wildcard site pattern");
    }
    host = host.slice(prefix.length);
    if (host.includes("*")) {
      throw new InvalidSiteError("only a single leading wildcard (*.example.com) is allowed");
    }
    if (isIpLiteral(host) || !host.includes(".")) {
      throw new InvalidSiteError("wildcard site must name a domain with at least two labels (e.g. https://*.example.com)");
    }
  } else if (host.includes("*")) {
    throw new InvalidSiteError("wildcards are only allowed as a leading subdomain label (https://*.example.com)");
  }

  let warning: string | null = null;
  if (url.protocol === "http:") {
    if (wildcard || !isLocalOrPrivateHost(host)) {
      throw new InvalidSiteError("http:// is only allowed for localhost and private network addresses; use https://");
    }
    const port = effectivePort(url.protocol, url.port);
    const normalized = formatOrigin(url.protocol, host, false, port);
    warning = `${normalized} uses unencrypted http:// (allowed only for local and private addresses)`;
    return { protocol: url.protocol, host, wildcard: false, port, normalized, warning };
  }

  const port = effectivePort(url.protocol, url.port);
  const normalized = formatOrigin(url.protocol, host, wildcard, port);
  return { protocol: url.protocol, host, wildcard, port, normalized, warning };
}

/** Validates, normalizes, and deduplicates a list of site patterns, returning any http warnings. */
export function normalizeSites(rawSites: readonly string[]): { sites: string[]; warnings: string[] } {
  const seen = new Set<string>();
  const sites: string[] = [];
  const warnings: string[] = [];
  for (const raw of rawSites) {
    const parsed = parseSitePattern(raw);
    if (seen.has(parsed.normalized)) continue;
    seen.add(parsed.normalized);
    sites.push(parsed.normalized);
    if (parsed.warning) warnings.push(parsed.warning);
  }
  return { sites, warnings };
}

/**
 * Pure origin matcher: decides whether `targetUrl` matches a stored site pattern.
 * Compares parsed scheme, host (lowercased, punycode, trailing-dot normalized) and port; never text prefixes.
 */
export function matchesSite(pattern: string, targetUrl: string): boolean {
  let parsedPattern: ParsedSitePattern;
  try {
    parsedPattern = parseSitePattern(pattern);
  } catch {
    return false;
  }

  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }

  if (target.protocol !== "https:" && target.protocol !== "http:") return false;
  if (target.username !== "" || target.password !== "") return false;
  if (target.protocol !== parsedPattern.protocol) return false;

  const targetPort = effectivePort(target.protocol, target.port);
  if (targetPort !== parsedPattern.port) return false;

  let targetHost: string;
  try {
    targetHost = stripTrailingDot(target.hostname.toLowerCase());
  } catch {
    return false;
  }

  if (!parsedPattern.wildcard) {
    return targetHost === parsedPattern.host;
  }

  // Wildcard `*.example.com` matches exactly one subdomain label, never the bare domain and never two levels.
  const suffix = `.${parsedPattern.host}`;
  if (!targetHost.endsWith(suffix)) return false;
  const sub = targetHost.slice(0, -suffix.length);
  return sub.length > 0 && !sub.includes(".");
}

/** True when `targetUrl` matches at least one site pattern in `patterns`. Empty list never matches. */
export function matchesAnySite(patterns: readonly string[], targetUrl: string): boolean {
  return patterns.some((p) => matchesSite(p, targetUrl));
}
