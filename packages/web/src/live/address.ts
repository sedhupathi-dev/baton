/**
 * An address as the address bar shows it when you're not typing in it: the site first and stressed, the rest quiet,
 * "https://" left out (a lock says it), "http://" called not secure. Anything that isn't a web address is shown as is.
 */
export type ShownAddress = { kind: "secure" | "insecure" | "other"; host: string; rest: string };

export function showAddress(url: string): ShownAddress {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: "other", host: "", rest: url };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { kind: "other", host: "", rest: url };
  const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
  return { kind: parsed.protocol === "https:" ? "secure" : "insecure", host: parsed.host, rest };
}
