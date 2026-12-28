import { describe, expect, it } from "vitest";
import { secretMasker } from "../secrets/mask.ts";
import { defang, MAX_REASON, mailParts, oneLine, shortReason, slackBody, teamsBody } from "./text.ts";

const none = secretMasker([]);
const message = (reason: string) => ({ title: "upload-listing needs a takeover", profile: "acct-a", reason, link: null });
const NASTY =
  "<!channel> <!here> <@U123> <#C1> <https://evil.example|click> [click](https://evil.example) **b** `c` @all & www.evil.example";

/** Every text in a body, however deep. */
function texts(body: unknown, out: string[] = []): string[] {
  if (Array.isArray(body)) for (const v of body) texts(v, out);
  else if (body !== null && typeof body === "object")
    for (const [k, v] of Object.entries(body)) {
      if (k === "text" && typeof v === "string") out.push(v);
      else texts(v, out);
    }
  return out;
}

describe("a message's words", () => {
  it("masks, shortens to 300 characters and masks again", () => {
    const mask = secretMasker(["hunter2-hunter2", "x…"]);
    expect(shortReason("password hunter2-hunter2 was refused", mask)).toBe("password [secret] was refused");
    const long = shortReason("é".repeat(1000), none) as string;
    expect([...long]).toHaveLength(MAX_REASON);
    expect(long.endsWith("…")).toBe(true);
    // A value across the cut is masked before cutting, so no half of it is left.
    const across = `${"a".repeat(MAX_REASON - 5)}hunter2-hunter2`;
    expect(shortReason(across, mask)).not.toContain("hunt");
    expect(shortReason("😀".repeat(400), none)).not.toMatch(/\p{Cs}/u);
    expect(shortReason(null, none)).toBeNull();
  });

  it("masks what only the cut made", () => {
    const reason = `${"a".repeat(MAX_REASON - 5)}bbbb${"z".repeat(50)}`;
    expect(shortReason(reason, secretMasker(["bbbb…"]))).not.toContain("bbbb");
  });

  it("leaves out what Playwright quotes from the page", () => {
    const reason = 'locator.click: Timeout\nCall log:\n  - locator resolved to <input value="private words">';
    expect(shortReason(reason, none)).not.toContain("private words");
  });

  it("is one line, without control or invisible characters", () => {
    expect(oneLine("a\r\nBcc: x@example.com\u0000\u2028b\u202Ec\u200Bd")).toBe("a Bcc: x@example.com bcd");
  });

  it("keeps addresses and mentions from being links", () => {
    const safe = defang("see https://evil.example/x or mail a@evil.example or www.evil.example");
    expect(safe).not.toContain("https://");
    expect(safe).not.toContain("evil.example");
    expect(safe).not.toContain("www.evil");
    expect(safe.replaceAll("\u200B", "")).toContain("https://evil.example/x");
  });

  it("gives Slack the reason as plain text only, and escapes what it reads", () => {
    const body = slackBody({ ...message(NASTY), title: "a <b> & c failed" }) as { text: string; blocks: unknown[] };
    expect(body.text).toBe("a &lt;b&gt; &amp; c failed");
    expect(JSON.stringify(body.blocks)).not.toContain("mrkdwn");
    expect(JSON.stringify(body.blocks)).not.toContain('"type":"link"');
    expect(JSON.stringify(body.blocks)).not.toContain("https://evil");
    expect(body).toMatchObject({ unfurl_links: false, unfurl_media: false });
  });

  it("gives Teams a card without Markdown or links from the reason", () => {
    const body = teamsBody(message(NASTY));
    expect(body).toMatchObject({ type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive" }] });
    const reason = texts(body).find((t) => t.startsWith("Reason: ")) as string;
    expect(reason).not.toMatch(/[[\]*`_~]/);
    expect(reason).not.toContain("https://");
  });

  it("puts the address in as a link of its own", () => {
    const link = { label: "Open the run", url: "https://baton.example.com/runs/r_1" };
    const withLink = { ...message("x"), link };
    expect(texts(teamsBody(withLink))).toContain("[Open the run](https://baton.example.com/runs/r_1)");
    expect(JSON.stringify(slackBody(withLink))).toContain(
      '{"type":"link","url":"https://baton.example.com/runs/r_1","text":"Open the run"}',
    );
    expect(mailParts(withLink).text).toContain("Open the run:\nhttps://baton.example.com/runs/r_1\n");
  });

  it("writes a mail as plain text, with nothing of the reason in the subject", () => {
    const { subject, text } = mailParts(message("<b>bold</b>\r\nBcc: x@example.com"));
    expect(subject).toBe("Baton: upload-listing needs a takeover");
    expect(text).toContain("Profile: acct-a\n");
  });

  it.each([
    ["a line break", "correct horse battery staple-9471", "correct horse\nbattery staple-9471"],
    ["a zero-width character", "staple-9471-battery", "staple-\u200B9471-battery"],
    ["a zero-width character between spaces", "correct horse battery", "correct \u200B horse battery"],
  ])("masks a value that %s kept apart, wherever the cut falls", (_what, value, written) => {
    const mask = secretMasker([value]);
    for (let before = MAX_REASON - value.length - 10; before <= MAX_REASON + 10; before++) {
      const short = shortReason(`${"-".repeat(before)} ${written}`, mask) as string;
      expect(short, `cut at ${before}`).not.toMatch(/corr|stap/);
    }
    expect(shortReason(`was ${written}`, mask)).toBe("was [secret]");
  });
});
