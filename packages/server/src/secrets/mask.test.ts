import { describe, expect, it } from "vitest";
import { MIN_MASKABLE_SECRET_LENGTH, maskMessage, maskSecrets, SECRET_MASK, secretMasker, secretNeedles } from "./mask.ts";

describe("maskSecrets", () => {
  it("replaces raw secret values in strings", () => {
    expect(maskSecrets("password is s3cr3t-value!", ["s3cr3t-value"])).toBe(`password is ${SECRET_MASK}!`);
    expect(maskSecrets("a s3cr3t b s3cr3t c", ["s3cr3t"])).toBe(`a ${SECRET_MASK} b ${SECRET_MASK} c`);
  });

  it("ignores secrets shorter than 4 characters", () => {
    expect(MIN_MASKABLE_SECRET_LENGTH).toBe(4);
    expect(secretNeedles("")).toEqual([]);
    expect(secretNeedles("a")).toEqual([]);
    expect(secretNeedles("abc")).toEqual([]);
    expect(maskSecrets("abc def ghi", ["a", "ab", "abc"])).toBe("abc def ghi");
    expect(maskSecrets("abcd def", ["abcd"])).toBe(`${SECRET_MASK} def`);
  });

  it("replaces URL-encoded forms (%20, +, URLSearchParams, and lowercase hex)", () => {
    const secret = "p@ss word/1&2=3!";
    const pct20 = encodeURIComponent(secret);
    const plus = pct20.replace(/%20/g, "+");
    const params = new URLSearchParams([["q", secret]]).toString().slice(2);
    const lower = pct20.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

    expect(maskSecrets(`https://app.example.com/?a=${pct20}`, [secret])).toBe(`https://app.example.com/?a=${SECRET_MASK}`);
    expect(maskSecrets(`https://app.example.com/?a=${plus}`, [secret])).toBe(`https://app.example.com/?a=${SECRET_MASK}`);
    expect(maskSecrets(`https://app.example.com/?a=${params}`, [secret])).toBe(`https://app.example.com/?a=${SECRET_MASK}`);
    expect(maskSecrets(`https://app.example.com/?a=${lower}`, [secret])).toBe(`https://app.example.com/?a=${SECRET_MASK}`);
  });

  it("replaces JSON-escaped forms", () => {
    const secret = 'line1\n"quoted"\\slash';
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    expect(maskSecrets(`{"pw":"${jsonEscaped}"}`, [secret])).toBe(`{"pw":"${SECRET_MASK}"}`);
  });

  it("replaces HTML-escaped forms including all common apostrophe entities", () => {
    const secret = `<"a&b'c">`;
    const html39 = "&lt;&quot;a&amp;b&#39;c&quot;&gt;";
    const htmlHex = "&lt;&quot;a&amp;b&#x27;c&quot;&gt;";
    const htmlApos = "&lt;&quot;a&amp;b&apos;c&quot;&gt;";

    expect(maskSecrets(`<p>${html39}</p>`, [secret])).toBe(`<p>${SECRET_MASK}</p>`);
    expect(maskSecrets(`<p>${htmlHex}</p>`, [secret])).toBe(`<p>${SECRET_MASK}</p>`);
    expect(maskSecrets(`<p>${htmlApos}</p>`, [secret])).toBe(`<p>${SECRET_MASK}</p>`);
  });

  it("replaces longer secrets before shorter substrings (including overridden values)", () => {
    const out = maskSecrets("new=hunter2025 old=hunter2", ["hunter2", "hunter2025"]);
    expect(out).toBe(`new=${SECRET_MASK} old=${SECRET_MASK}`);
  });

  it("handles regex metacharacters inside secrets safely", () => {
    const secret = "a.*+?^$" + "{}()|[]\\b";
    expect(maskSecrets(`val=${secret} other=axxxb`, [secret])).toBe(`val=${SECRET_MASK} other=axxxb`);
  });

  it("recursively masks nested objects, arrays, and object keys while preserving primitives", () => {
    const secret = "top-secret-99";
    const input = {
      url: `https://app.example.com/?pw=${encodeURIComponent(secret)}`,
      title: `Welcome ${secret}`,
      text: null,
      count: 3,
      ok: true,
      value: {
        nested: [secret, 42, false],
        [`key-${secret}`]: `val-${secret}`,
      },
      batch: {
        done: 1,
        failed: { index: 1, error: `locator.fill("${secret}") failed` },
      },
    };
    expect(maskSecrets(input, [secret])).toEqual({
      url: `https://app.example.com/?pw=${SECRET_MASK}`,
      title: `Welcome ${SECRET_MASK}`,
      text: null,
      count: 3,
      ok: true,
      value: {
        nested: [SECRET_MASK, 42, false],
        [`key-${SECRET_MASK}`]: `val-${SECRET_MASK}`,
      },
      batch: {
        done: 1,
        failed: { index: 1, error: `locator.fill("${SECRET_MASK}") failed` },
      },
    });
  });

  it("handles circular object references without throwing", () => {
    const obj: Record<string, unknown> = { msg: "secret-1234" };
    obj.self = obj;
    const masked = maskSecrets(obj, ["secret-1234"]);
    expect(masked.msg).toBe(SECRET_MASK);
    expect(masked.self).toBe(masked);
  });

  it("returns the input unchanged when there are no maskable secrets", () => {
    const input = { url: "https://app.example.com", title: "Home" };
    expect(maskSecrets(input, [])).toBe(input);
    expect(maskSecrets(input, ["ab", "xyz"])).toBe(input);
  });
});

describe("secretNeedles, encoded and partial forms", () => {
  const password = "made-up-pw-7Q!";

  it("masks a Basic sign-in header whatever the user name's length", () => {
    const mask = secretMasker([password]);
    for (const user of ["abc", "abcd", "abcde"]) {
      for (const encoding of ["base64", "base64url"] as const) {
        const encoded = Buffer.from(`${user}:${password}`).toString(encoding);
        const out = mask(`Authorization: Basic ${encoded}`);
        expect(out).toContain(SECRET_MASK);
        // What's left covers only the user name and the characters shared with it.
        expect(out.replace("Authorization: Basic ", "").replace(SECRET_MASK, "").length).toBeLessThanOrEqual(9);
      }
    }
  });

  it("masks the value encoded inside a longer text", () => {
    const encoded = Buffer.from(`x=${password}&next=1`).toString("base64");
    expect(secretMasker([password])(encoded)).toContain(SECRET_MASK);
  });

  it("masks each longer line of a value with several lines, and the value without spaces around it", () => {
    const key = "-----BEGIN MADE UP KEY-----\nQUJDREVGR0hJSktMTU5PUA\nshort\n-----END MADE UP KEY-----\n";
    const mask = secretMasker([key]);
    expect(mask("got QUJDREVGR0hJSktMTU5PUA here")).toBe(`got ${SECRET_MASK} here`);
    expect(mask("a short line")).toBe("a short line");
    expect(secretMasker(["  spaced-value \n"])("<spaced-value>")).toBe(`<${SECRET_MASK}>`);
  });

  it("masks a value whose repeated spaces a page shows as one", () => {
    expect(maskSecrets("Password: Blue Kettle 77.", ["Blue  Kettle\t77"])).toBe("Password: [secret].");
  });

  it("leaves ordinary text alone", () => {
    const text = Array.from(
      { length: 200 },
      (_, i) => `line ${i}: the upload of item ${i * 7} to https://app.example.com/items/${i} finished for acct-a of team`,
    ).join("\n");
    expect(secretMasker([password, "another made up value", "k3y\nQUJDREVGR0hJSktMTU5PUA"])(text)).toBe(text);
  });
});

describe("HTML forms", () => {
  // Every character HTML, a template or JSON may write another way.
  const value = `k&y <b> "q" it's ü\u00a0x y`;
  const amp = value.replaceAll("&", "&amp;");
  const escaped = amp.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const mask = secretMasker([value]);
  const hidden = (form: string) => expect(mask(`<p>${form}</p>`), form).toBe(`<p>${SECRET_MASK}</p>`);
  const inJson = (form: string) => expect(mask(JSON.stringify({ html: form })), form).toBe(JSON.stringify({ html: SECRET_MASK }));

  it("masks text and attributes as browsers serialise them", () => {
    // innerHTML of a text node, an attribute in current Chrome, and in older Chrome.
    for (const form of [escaped, escaped.replaceAll('"', "&quot;"), amp.replaceAll('"', "&quot;")]) {
      hidden(form);
      hidden(form.replaceAll("\u00a0", "&nbsp;"));
      inJson(form);
      inJson(form.replaceAll("\u00a0", "&nbsp;"));
    }
  });

  it("masks every way of writing each character, also inside a JSON string", () => {
    for (const brackets of [amp, escaped]) {
      for (const quote of ['"', "&quot;", "&#34;", "&#x22;"]) {
        for (const apostrophe of ["'", "&#39;", "&#039;", "&#x27;", "&apos;"]) {
          const form = brackets.replaceAll('"', quote).replaceAll("'", apostrophe);
          hidden(form);
          inJson(form);
        }
      }
    }
  });

  it("masks a space the page shows as a no-break one", () => {
    const mask = secretMasker(["made up & value"]);
    expect(mask("made&nbsp;up &amp;\u00a0value")).toBe(SECRET_MASK);
  });

  it("keeps the text around a match as it was, its no-break spaces too", () => {
    const mask = secretMasker(["made up & value", "other\u00a0value"]);
    expect(mask("a&nbsp;b\u00a0c made&nbsp;up\u00a0&amp; value&nbsp;d\u00a0e made up &amp;&nbsp;value&nbsp;")).toBe(
      `a&nbsp;b\u00a0c ${SECRET_MASK}&nbsp;d\u00a0e ${SECRET_MASK}&nbsp;`,
    );
    expect(mask("&nbsp;&nbsp;other&nbsp;value&nbsp;&nbsp;other value\u00a0")).toBe(
      `&nbsp;&nbsp;${SECRET_MASK}&nbsp;&nbsp;${SECRET_MASK}\u00a0`,
    );
    expect(mask("nothing&nbsp;here\u00a0")).toBe("nothing&nbsp;here\u00a0");
  });

  it("masks a value that has &nbsp; in it as text", () => {
    const mask = secretMasker(["made&nbsp;up-value"]);
    for (const form of ["made&nbsp;up-value", "made&amp;nbsp;up-value"]) expect(mask(`<${form}>`)).toBe(`<${SECRET_MASK}>`);
  });

  it("doesn't take a line of nothing but &nbsp; for every space", () => {
    const mask = secretMasker(["made-up-first-line\n&nbsp;&nbsp;\nmade-up-last-line"]);
    expect(mask("two  spaces, one&nbsp;more: made-up-last-line")).toBe(`two  spaces, one&nbsp;more: ${SECRET_MASK}`);
  });

  it("searches as fast for awkward values as for plain ones", () => {
    const page = `<p class="a">it's &quot;ordinary&quot;&nbsp;text &amp; more</p> <p>and more of the same</p> `.repeat(500);
    /** The quickest of a few searches, in ms: what else the machine does only adds to it. */
    const time = (value: (i: number) => string, text: string) => {
      const mask = secretMasker(Array.from({ length: 100 }, (_, i) => value(i)));
      mask("x");
      return Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = performance.now();
          mask(text);
          return performance.now() - start;
        }),
      );
    };
    for (const text of [page, page.replaceAll("&nbsp;", " ")]) {
      const plain = time((i) => `made-up-value-${i * 7919}`, text);
      const awkward = time((i) => ` ${i * 7919} & "<b> def' x`, text);
      // A pattern that can't tell where a match may start is hundreds of times slower.
      expect(awkward).toBeLessThan(plain * 25 + 20);
    }
  });

  it("keeps the number of forms bounded and without doubles", () => {
    // The worst one-line value: every such character, a backslash (JSON), spaces around it and repeated ones.
    const worst = `  k&y <b>  "q" it's ü\\ \u00a0x  `;
    const needles = secretNeedles(worst);
    expect(new Set(needles).size).toBe(needles.length);
    expect(needles.length).toBeLessThan(200);
    expect(secretNeedles("plain-made-up-value").length).toBeLessThan(20);
  });

  it("leaves ordinary text alone", () => {
    const text = `<p title="it's &quot;here&quot;">k&amp;y &lt;b&gt; it&#39;s&nbsp;q</p> {"html":"<p class=\\"a\\">"}`;
    expect(mask(text)).toBe(text);
  });
});

describe("maskMessage", () => {
  const mask = secretMasker(["made-up-value-77"]);

  it("leaves out quotes that Playwright cut off, also inside a printed error, and keeps whole ones", () => {
    const message = [
      "locator.click: Error: strict mode violation: locator('li') resolved to 2 elements:",
      "    1) <li>Password: made-up-value-77</li> aka getByText('Password: made-up-')",
      "  - locator resolved to <button>Save</button>",
      '      - <div title="xx made-up-v…">Text in front made-up-val…</div> from <p>…</p> subtree intercepts pointer events',
      `    '      - <div title="xx made-up-v…">made-up-val…</div> intercepts pointer events',`,
      "  - waiting 20ms",
    ].join("\n");
    expect(maskMessage(message, mask)).toBe(
      [
        "locator.click: Error: strict mode violation: locator('li') resolved to 2 elements:",
        "    1) <li>Password: [secret]</li>",
        "  - locator resolved to <button>Save</button>",
        "      - <…> subtree intercepts pointer events",
        "    '      - <…> intercepts pointer events',",
        "  - waiting 20ms",
      ].join("\n"),
    );
  });

  it("changes nothing when there's nothing to mask, or no quote", () => {
    const quote = "- <p>Loading…</p>";
    expect(maskMessage(quote, secretMasker([]))).toBe(quote);
    for (const text of ["Loading… a < b", "Uploading <photo.jpg>…", '- <div class="x">…</div> is in front'])
      expect(maskMessage(text, mask)).toBe(text);
  });
});
