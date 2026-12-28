import { type Masker, stripPageQuotes } from "../secrets/mask.ts";

/** The fields of an answer that carry a run's or an error's own words. */
const WORDS = new Set(["reason", "message"]);

/** Text that looks like it comes from Playwright, which quotes pieces of the page. */
const FROM_PLAYWRIGHT = /Call log:|strict mode violation|\b(locator|page|frame|elementHandle)\.\w+: /;
/** A quote from a call log that reached the log on its own line (a printed error; Node puts some in quotes). */
const QUOTED_LINE = /^\s*(?:['"`]\s*)?(- +(locator resolved to|unexpected value|<)|\d+\) <)/;

export function withoutQuotes(text: string): string {
  if (FROM_PLAYWRIGHT.test(text)) return stripPageQuotes(text);
  return QUOTED_LINE.test(text) ? "[a quote from the page is left out]" : text;
}

function stripIn(value: unknown, key: string): unknown {
  if (typeof value === "string") return WORDS.has(key) ? withoutQuotes(value) : value;
  if (Array.isArray(value)) return value.map((v) => stripIn(v, key));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripIn(v, k)]));
}

/**
 * The last look at what an agent token gets: every stored secret is masked and, when there are any, the pieces of a
 * page that Playwright quotes are left out of reasons and messages (it cuts them off, so no mask would know them).
 */
export function cleanForAgent<T>(answer: T, mask: Masker, hasSecrets: boolean): T {
  return mask(hasSecrets ? (stripIn(answer, "") as T) : answer);
}
