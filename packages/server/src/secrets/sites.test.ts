import { describe, expect, it } from "vitest";
import { InvalidSiteError, matchesAnySite, matchesSite, normalizeSites, parseSitePattern } from "./sites.ts";

describe("site pattern parsing and normalization", () => {
  it("normalizes case, default port, trailing dot, and punycode", () => {
    expect(parseSitePattern("HTTPS://APP.EXAMPLE.COM:443").normalized).toBe("https://app.example.com");
    expect(parseSitePattern("https://app.example.com.").normalized).toBe("https://app.example.com");
    expect(parseSitePattern("https://bücher.example.com").normalized).toBe("https://xn--bcher-kva.example.com");
    expect(parseSitePattern("https://*.EXAMPLE.COM:8443").normalized).toBe("https://*.example.com:8443");
  });

  it("allows http only for localhost and private LAN addresses with a warning", () => {
    for (const url of [
      "http://localhost",
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "http://[::1]:8080",
      "http://10.0.0.5",
      "http://172.16.1.2:9000",
      "http://192.168.1.10",
    ]) {
      const parsed = parseSitePattern(url);
      expect(parsed.warning, url).toContain("http://");
    }

    for (const bad of ["http://app.example.com", "http://8.8.8.8", "http://*.localhost", "http://*.example.com"]) {
      expect(() => parseSitePattern(bad), bad).toThrow(InvalidSiteError);
    }
  });

  it("rejects paths, queries, fragments, user info, bad wildcards, and non-http schemes", () => {
    for (const bad of [
      "",
      " https://app.example.com ",
      "https://app.example.com/login",
      "https://app.example.com/",
      "https://app.example.com?a=1",
      "https://app.example.com#top",
      "https://user:pass@app.example.com",
      "https://user@app.example.com",
      "https://*.*.example.com",
      "https://a.*.example.com",
      "https://*.com",
      "https://*.127.0.0.1",
      "ftp://app.example.com",
      "javascript:alert(1)",
      "app.example.com",
      "https://app.example.com..",
    ]) {
      expect(() => parseSitePattern(bad), bad).toThrow(InvalidSiteError);
    }
  });

  it("deduplicates normalized sites and collects warnings", () => {
    const res = normalizeSites([
      "HTTPS://APP.EXAMPLE.COM:443",
      "https://app.example.com",
      "http://127.0.0.1:8080",
      "http://127.0.0.1:8080",
    ]);
    expect(res.sites).toEqual(["https://app.example.com", "http://127.0.0.1:8080"]);
    expect(res.warnings).toHaveLength(1);
  });
});

describe("site origin matching table", () => {
  const cases: Array<[string, string, boolean, string]> = [
    // Exact matches
    ["https://app.example.com", "https://app.example.com/login?next=/", true, "exact origin with path and query"],
    ["https://app.example.com", "https://app.example.com:443/login", true, "explicit default https port"],
    ["http://localhost:80", "http://localhost/home", true, "explicit default http port"],
    // Port differences
    ["https://app.example.com", "https://app.example.com:8443/login", false, "non-default port mismatch"],
    ["https://app.example.com:8443", "https://app.example.com/login", false, "pattern port required"],
    ["https://app.example.com:8443", "https://app.example.com:8443/login", true, "matching non-default port"],
    // Scheme differences
    ["https://app.example.com", "http://app.example.com/login", false, "https pattern rejects http"],
    ["http://127.0.0.1:8080", "https://127.0.0.1:8080/login", false, "http pattern rejects https"],
    // Capitals
    ["https://app.example.com", "HTTPS://APP.EXAMPLE.COM/Login", true, "case-insensitive scheme and host"],
    ["HTTPS://APP.EXAMPLE.COM", "https://app.example.com/login", true, "case-insensitive pattern"],
    // Trailing dot
    ["https://app.example.com", "https://app.example.com./login", true, "trailing dot in target"],
    ["https://app.example.com.", "https://app.example.com/login", true, "trailing dot in pattern"],
    ["https://app.example.com", "https://app.example.com../login", false, "double trailing dot rejected"],
    // Punycode
    ["https://bücher.example.com", "https://xn--bcher-kva.example.com/page", true, "unicode pattern matches punycode target"],
    ["https://xn--bcher-kva.example.com", "https://bücher.example.com/page", true, "punycode pattern matches unicode target"],
    // User info
    ["https://app.example.com", "https://app.example.com@evil.test/login", false, "userinfo spoofing host rejected"],
    ["https://app.example.com", "https://user:pass@app.example.com/login", false, "userinfo on matching host rejected"],
    // Prefix / suffix spoofing
    ["https://example.com", "https://example.com.evil.test/login", false, "prefix spoofing rejected"],
    ["https://*.example.com", "https://example.com.evil.test/login", false, "wildcard rejects prefix spoofing"],
    ["https://example.com", "https://notexample.com/login", false, "suffix spoofing rejected"],
    // Wildcard rules
    ["https://*.example.com", "https://app.example.com/login", true, "wildcard matches one subdomain level"],
    ["https://*.example.com", "https://APP.EXAMPLE.COM./login", true, "wildcard matches with capitals and trailing dot"],
    ["https://*.example.com", "https://example.com/login", false, "wildcard does not match bare domain"],
    ["https://*.example.com", "https://a.b.example.com/login", false, "wildcard does not match two levels"],
    ["https://*.example.com:8443", "https://app.example.com:8443/login", true, "wildcard with port matches"],
    ["https://*.example.com:8443", "https://app.example.com/login", false, "wildcard with port rejects default port"],
  ];

  it.each(cases)("%s vs %s -> %s (%s)", (pattern, target, expected) => {
    expect(matchesSite(pattern, target)).toBe(expected);
  });

  it("never matches when the site list is empty", () => {
    expect(matchesAnySite([], "https://app.example.com")).toBe(false);
    expect(matchesAnySite(["https://app.example.com"], "https://app.example.com/x")).toBe(true);
  });
});
