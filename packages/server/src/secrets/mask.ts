/** Replacement marker used wherever a secret value is masked out of output. */
export const SECRET_MASK = "[secret]";

/** Values shorter than this cannot be masked reliably without corrupting ordinary text. */
export const MIN_MASKABLE_SECRET_LENGTH = 4;

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(s: string): string {
  return s.replace(REGEX_META, "\\$&");
}

function addPercentVariants(out: Set<string>, encoded: string): void {
  out.add(encoded);
  const lower = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  out.add(lower);
}

/** Parts of an encoded form shorter than this hit ordinary text. */
const MIN_BASE64_PART = 8;
/** A shorter line of a multi-line value (a private key) isn't masked on its own. */
const MIN_SECRET_LINE = 8;

/** How HTML writes a quote and an apostrophe; the first of each leaves it as it is. */
type Spellings = { quotes: readonly string[]; apostrophes: readonly string[] };
/** Every way browsers, libraries and templates do, for a value as a whole. */
const ALL_SPELLINGS: Spellings = {
  quotes: ['"', "&quot;", "&#34;", "&#x22;"],
  apostrophes: ["'", "&#39;", "&#039;", "&#x27;", "&apos;"],
};
/** The usual ones, for its lines and its form with single spaces, so the pattern doesn't grow too big. */
const USUAL_SPELLINGS: Spellings = { quotes: ['"', "&quot;"], apostrophes: ["'", "&#39;", "&#x27;", "&apos;"] };

/**
 * HTML-escaped forms, and each of them inside a JSON string (a logged object with HTML in it). `&` is always escaped,
 * `<` and `>` both or neither, the quotes in any of their ways: `innerHTML` leaves them in text, a template doesn't.
 * A no-break space written as `&nbsp;` is left to `maskStringWith`.
 */
function addHtmlForms(variants: Set<string>, text: string, { quotes, apostrophes }: Spellings): void {
  const amp = text.replaceAll("&", "&amp;");
  for (const brackets of [amp, amp.replaceAll("<", "&lt;").replaceAll(">", "&gt;")]) {
    for (const quote of quotes) {
      for (const apostrophe of apostrophes) {
        const html = brackets.replaceAll('"', quote).replaceAll("'", apostrophe);
        variants.add(html);
        variants.add(JSON.stringify(html).slice(1, -1));
      }
    }
  }
}

/** The forms of one piece of text: raw, URL-encoded and JSON-escaped (HTML: `addHtmlForms`). */
function addTextForms(variants: Set<string>, text: string): void {
  variants.add(text);

  // URL-encoded forms: standard encodeURIComponent (%20), form-urlencoded (+), URLSearchParams, and encodeURI.
  // They all throw or replace on a lone surrogate, which no URL can carry anyway.
  if (text.isWellFormed()) {
    const uriComp = encodeURIComponent(text);
    addPercentVariants(variants, uriComp);
    addPercentVariants(variants, uriComp.replace(/%20/g, "+"));
    addPercentVariants(variants, new URLSearchParams([["k", text]]).toString().slice(2));
    addPercentVariants(variants, encodeURI(text));
  }

  // JSON string body (without surrounding quotes).
  variants.add(JSON.stringify(text).slice(1, -1));
}

/**
 * Base64 and base64url of `text` wherever it starts inside a longer encoded text (`user:password`): for each of
 * the 3 offsets, the characters that don't depend on the neighbours, and the same up to the end of the text.
 */
function addBase64Forms(variants: Set<string>, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    // The first characters also carry bits of the bytes in front.
    const start = Math.ceil((offset * 8) / 6);
    const own = Math.floor((padded.length * 8) / 6);
    for (const encoding of ["base64", "base64url"] as const) {
      const encoded = padded.toString(encoding);
      for (const part of [encoded.slice(start, own), encoded.slice(start)]) {
        if (part.length >= MIN_BASE64_PART) variants.add(part);
      }
    }
  }
}

/**
 * Expands a single secret value into the string forms it may appear in: as text (see `addTextForms`), also without
 * the spaces around it, with repeated spaces as one (how a page's text reads), line by line, and base64-encoded.
 */
export function secretNeedles(raw: string): string[] {
  if (raw.length < MIN_MASKABLE_SECRET_LENGTH) return [];

  const variants = new Set<string>();
  // A page's text comes with every run of spaces as one.
  const trimmed = raw.trim();
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const whole = new Set([raw, trimmed, collapsed].filter((v) => v.length >= MIN_MASKABLE_SECRET_LENGTH));
  for (const text of whole) {
    addTextForms(variants, text);
    addBase64Forms(variants, text);
  }
  // In HTML the spaces around a value stay as they are, so the forms without them are found in the ones with them.
  const main = trimmed.length >= MIN_MASKABLE_SECRET_LENGTH ? trimmed : raw;
  addHtmlForms(variants, main, ALL_SPELLINGS);
  if (collapsed !== main && whole.has(collapsed)) addHtmlForms(variants, collapsed, USUAL_SPELLINGS);
  const lines = raw.split(/\r\n|\r|\n/);
  if (lines.length > 1) {
    for (const line of lines.map((l) => l.trim())) {
      if (line.length < MIN_SECRET_LINE) continue;
      addTextForms(variants, line);
      addHtmlForms(variants, line, USUAL_SPELLINGS);
    }
  }

  // A no-break space is searched for as an ordinary one (see `maskStringWith`); encoded, it stays as it is.
  const needles = new Set([...variants].map((v) => v.replaceAll("\u00a0", " ")));
  return [...needles].filter((v) => v.length >= MIN_MASKABLE_SECRET_LENGTH);
}

/** The ways a page writes a no-break space: the character, or in HTML. */
const NO_BREAK_SPACE = /\u00a0|&nbsp;/g;

function buildPattern(values: readonly string[]): RegExp | null {
  const all = new Set<string>();
  for (const v of values) {
    // A value can have `&nbsp;` in it as text, which then reads as a space in the needle and in what's searched.
    for (const needle of secretNeedles(v)) {
      const searched = needle.replace(NO_BREAK_SPACE, " ");
      // `&nbsp;` alone would mask every space.
      if (searched.length >= MIN_MASKABLE_SECRET_LENGTH) all.add(searched);
    }
  }
  if (all.size === 0) return null;
  // Longest first so superstrings and encoded forms match before shorter substrings.
  const sorted = [...all].sort((a, b) => b.length - a.length);
  return new RegExp(sorted.map(escapeRegex).join("|"), "g");
}

/**
 * No-break spaces count as ordinary ones. The text is searched in a copy that has them as such, not by a pattern
 * that allows both at every space: that one is hundreds of times slower with many values. What isn't masked stays
 * as it was.
 */
function maskStringWith(text: string, pattern: RegExp): string {
  if (!text.includes("\u00a0") && !text.includes("&nbsp;")) return text.replace(pattern, SECRET_MASK);
  const copy = text.replace(NO_BREAK_SPACE, " ");
  // Most texts hold no value, and noting the places of thousands of `&nbsp;` takes much longer than the search.
  if (copy.search(pattern) < 0) return text;
  /** Where in the copy a space stands for the six characters of `&nbsp;`, in order. */
  const entities: number[] = [];
  text.replace(NO_BREAK_SPACE, (space, at: number) => {
    if (space.length > 1) entities.push(at - 5 * entities.length);
    return space;
  });
  let before = 0;
  /** The place in `text` of a place in the copy; asked in order. */
  const inText = (at: number) => {
    while (before < entities.length && (entities[before] as number) < at) before++;
    return at + 5 * before;
  };
  let out = "";
  let kept = 0;
  // Not `matchAll`: it makes a new pattern of this one at each call, which takes long for a big one.
  copy.replace(pattern, (found: string, at: number) => {
    const from = inText(at);
    out += text.slice(kept, from) + SECRET_MASK;
    kept = inText(at + found.length);
    return found;
  });
  return out + text.slice(kept);
}

function maskUnknownWith(value: unknown, pattern: RegExp, numbers: ReadonlySet<string>, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === "string") return maskStringWith(value, pattern);
  // A code kept as a number: only when the whole number is a value.
  if (typeof value === "number") return numbers.has(String(value)) ? SECRET_MASK : value;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(maskUnknownWith(item, pattern, numbers, seen));
    return out;
  }

  // Only traverse plain objects; leave special instances (e.g. Uint8Array, Date) untouched.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    const maskedKey = maskStringWith(k, pattern);
    out[maskedKey] = maskUnknownWith(v, pattern, numbers, seen);
  }
  return out;
}

export interface Masker {
  <T>(value: T): T;
  /** It has no value to look for, so it changes nothing. */
  readonly empty: boolean;
}

/**
 * A masker for one set of values, built once: it replaces every maskable value (length >= 4) and its other forms
 * (`secretNeedles`) with `[secret]` in strings, arrays, and plain objects (both keys and values).
 */
export function secretMasker(secretValues: readonly string[]): Masker {
  const pattern = buildPattern(secretValues);
  const numbers = new Set(secretValues.filter((v) => v.length >= MIN_MASKABLE_SECRET_LENGTH));
  const mask = <T>(value: T): T => (pattern ? (maskUnknownWith(value, pattern, numbers, new WeakMap()) as T) : value);
  return Object.assign(mask, { empty: pattern === null });
}

/** `secretMasker` for one use. */
export function maskSecrets<T>(value: T, secretValues: readonly string[]): T {
  return secretMasker(secretValues)(value);
}

/** Lines of Playwright's call log in its own words. Everything else can be a quote from the page. */
const OWN_WORDS =
  /^\s*(Call log:|- (waiting for|attempting|retrying|scrolling|done scrolling|performing|element is|element was|element not) [^<]*)$/;

/** A Playwright message without the pieces of the page it quotes (it cuts long texts off, so no mask would know them). */
export function stripPageQuotes(message: string): string {
  const [first = "", ...rest] = message.split("\n");
  const kept = rest.flatMap((line) => {
    if (OWN_WORDS.test(line)) return [line];
    return line.includes("intercepts pointer events") ? ["    - another element is in front of it"] : [];
  });
  return [first, ...kept].join("\n");
}

const CUT = "…";
/** The locator Playwright suggests for an element, with the first words of its text and no sign of the cut. */
const SUGGESTED = / aka (?:getBy\w+|locator|frameLocator)\([\s\S]*$/;

function withoutCutQuote(line: string): string {
  const text = line.replace(SUGGESTED, "");
  const start = text.search(/<[a-z][\w-]*[\s>]/i);
  // `<div>…</div>` stands for the elements inside, which aren't quoted at all.
  const cut = text.replaceAll(`>${CUT}</`, ">.</").lastIndexOf(CUT);
  if (start < 0 || cut < start) return text;
  const end = Math.max(cut, text.lastIndexOf(">")) + 1;
  return `${text.slice(0, start)}<${CUT}>${text.slice(end)}`;
}

/**
 * Leaves out the quotes from a page that Playwright cut off: half a value in them is one no mask would find.
 * Whole quotes stay, for people to read.
 */
export function withoutCutQuotes(text: string): string {
  if (!text.includes(CUT) && !text.includes(" aka ")) return text;
  return text.split("\n").map(withoutCutQuote).join("\n");
}

/** Masks text that can be an error's own words: also without the quotes that were cut off. */
export function maskMessage(text: string, mask: Masker): string {
  return mask.empty ? text : mask(withoutCutQuotes(text));
}
