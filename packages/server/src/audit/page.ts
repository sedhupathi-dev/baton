/**
 * What the audit log keeps of a page command: its kind, what it acted on, and nothing that was typed, chosen, read or
 * run. So never a `value`, a key, a selected option, code, or a page's text.
 *
 * In two steps, with masking between them: `auditedCommand` picks what's kept, whole, and `shortenedCommand` makes it
 * short. Shortened first, a secret could be cut in two, and no mask would know either half.
 */
import type { SinglePageCommand, Target } from "@baton/shared";

/** How the holder named the element. Long texts are cut: a name says which element it is in its first words. */
const MAX_TARGET_TEXT = 80;

const cut = (s: string) => (s.length > MAX_TARGET_TEXT ? `${s.slice(0, MAX_TARGET_TEXT)}…` : s);

/** An address without what's after `?` and `#`, and without a name and password in it. */
export function bareAddress(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return "[not an address]";
  }
  // `data:` and `javascript:` addresses are all content.
  if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol;
  return `${url.origin}${url.pathname}`;
}

export function auditedCommand(command: SinglePageCommand): Record<string, unknown> {
  const { kind } = command;
  switch (command.kind) {
    case "click":
    case "fill":
    case "select":
      return { kind, target: command.target };
    case "fillSecret":
      return { kind, target: command.target, secret: command.secret };
    case "press":
      return command.target ? { kind, target: command.target } : { kind };
    case "upload":
      return { kind, target: command.target, files: command.files.length };
    case "goto":
      return { kind, url: command.url };
    case "action":
      return { kind, name: command.name };
    default:
      return { kind };
  }
}

export function shortenedCommand(data: Record<string, unknown>): Record<string, unknown> {
  const { target, url } = data as { target?: Target; url?: string };
  return {
    ...data,
    ...(target && {
      target: Object.fromEntries(Object.entries(target).map(([k, v]) => [k, typeof v === "string" ? cut(v) : v])),
    }),
    ...(url !== undefined && { url: bareAddress(url) }),
  };
}
