/**
 * What a message says, and how it's made harmless for where it goes. A run's reason is free text (a script's, or an
 * error's), so it can't be trusted to be only words.
 */
import type { ChannelEvent, ChannelKind } from "@baton/shared";
import { withoutQuotes } from "../http/agent-clean.ts";
import type { Masker } from "../secrets/mask.ts";

export const MAX_REASON = 300;

/**
 * Masked after every step that changes the text: making it one line can join what kept a value from being recognised,
 * and cutting can leave a form of one that only shows up then.
 */
export function shortReason(reason: string | null, mask: Masker): string | null {
  if (reason === null) return null;
  const masked = mask(withoutQuotes(mask(reason)));
  const one = mask(oneLine(masked));
  const characters = [...one];
  const short = characters.length > MAX_REASON ? `${characters.slice(0, MAX_REASON - 1).join("")}…` : one;
  return mask(short) || null;
}

/** No line breaks, control characters or invisible ones (which can turn text around, or hide parts of it). */
export function oneLine(text: string): string {
  // Invisible ones go first, so that the spaces around one become one space.
  return text
    .replace(/[\p{Cf}\p{Cs}]/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
}

/** A zero-width space: invisible, and no chat or mail program makes a link or a mention across it. */
const BREAK = "\u200B";

/** Keeps addresses, links and mentions in free text from being links and mentions. */
export function defang(text: string): string {
  return text
    .replace(/:(?=\S)/g, `:${BREAK}`)
    .replace(/(?<=[\p{L}\p{N}_-])\.(?=[\p{L}\p{N}_-])/gu, `${BREAK}.`)
    .replace(/[@#]/g, `$&${BREAK}`);
}

/** Teams reads Markdown in a card's text. Look-alikes of its marks read the same and mean nothing. */
const MARKDOWN_MARKS: Record<string, string> = { "[": "［", "]": "］", "*": "∗", _: "＿", "`": "ˋ", "~": "∼" };
const noMarkdown = (text: string) => text.replace(/[[\]*_`~]/g, (c) => MARKDOWN_MARKS[c] ?? c);

/** What to send: none of it text that came from a page. */
export type Message = {
  /** `upload-listing needs a takeover`: names and fixed words only. */
  title: string;
  profile: string | null;
  /** Masked and shortened, not yet made harmless. */
  reason: string | null;
  /** The run's address, or a takeover link. */
  link: { label: string; url: string } | null;
};

const HAPPENED: Record<ChannelEvent, string> = {
  needs_takeover: "needs a takeover",
  failed: "failed",
  parked: "was parked",
  done: "is done",
};

export const titleOf = (automation: string, event: ChannelEvent): string => `${automation} ${HAPPENED[event]}`;

export const testMessage = (channel: string): Message => ({
  title: `Test message from Baton (channel ${channel})`,
  profile: null,
  reason: null,
  link: null,
});

/** Slack's `rich_text` shows text as it is: no `<!channel>`, no `<@U…>`, no links but the ones given as links. */
export function slackBody({ title, profile, reason, link }: Message): unknown {
  const line = (text: string) => ({ type: "rich_text_section", elements: [{ type: "text", text }] });
  const lines = [line(title)];
  if (profile !== null) lines.push(line(`Profile: ${profile}`));
  if (reason !== null) lines.push(line(`Reason: ${defang(reason)}`));
  return {
    // Only shown in notifications, where Slack does read marks: nothing but names and fixed words.
    text: slackEscape(title),
    blocks: [
      { type: "rich_text", elements: lines },
      ...(link
        ? [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "link", url: link.url, text: link.label }] }] }]
        : []),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

export const slackEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What a Teams workflow takes: a message with an Adaptive Card. */
export function teamsBody({ title, profile, reason, link }: Message): unknown {
  const block = (text: string, more: object = {}) => ({ type: "TextBlock", text, wrap: true, ...more });
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [
            block(noMarkdown(title), { weight: "Bolder" }),
            ...(profile !== null ? [block(`Profile: ${noMarkdown(profile)}`)] : []),
            ...(reason !== null ? [block(`Reason: ${noMarkdown(defang(reason))}`)] : []),
            ...(link ? [block(`[${link.label}](${link.url.replace(/\(/g, "%28").replace(/\)/g, "%29")})`)] : []),
          ],
        },
      },
    ],
  };
}

/** Plain text only: there is no HTML to get anything into. */
export function mailParts({ title, profile, reason, link }: Message): { subject: string; text: string } {
  const lines = [title];
  if (profile !== null) lines.push(`Profile: ${profile}`);
  if (reason !== null) lines.push(`Reason: ${defang(reason)}`);
  if (link) lines.push("", `${link.label}:`, link.url);
  return { subject: `Baton: ${title}`, text: `${lines.join("\n")}\n` };
}

export const BODIES: Record<Exclude<ChannelKind, "email">, (m: Message) => unknown> = { slack: slackBody, teams: teamsBody };
