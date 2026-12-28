/**
 * Which webhook addresses are taken. Only the hosts Slack and Teams give theirs on, over https, so nothing can be
 * pointed somewhere else. The whole address is the secret: no error repeats any of it.
 */
import { ApiError } from "@baton/shared";

export type WebhookKind = "slack" | "teams";

const SLACK_HOSTS: ReadonlySet<string> = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
/** Teams has no fixed host: each environment has its own, below one of these. */
const TEAMS_SUFFIXES: readonly string[] = [".environment.api.powerplatform.com"];
/** Where Teams addresses used to be. These stopped working, which is worth saying. */
const TEAMS_OLD_SUFFIXES: readonly string[] = [".logic.azure.com", ".webhook.office.com"];
const TEAMS_OLD_HOSTS: ReadonlySet<string> = new Set(["outlook.office.com", "outlook.office365.com"]);

const refuse = (message: string): never => {
  throw new ApiError("invalid", message);
};

const WANTED = {
  slack: "give a Slack incoming webhook address (https://hooks.slack.com/services/…)",
  teams: "give the address the Workflows app in Teams shows (https://….environment.api.powerplatform.com/…)",
} as const;

/** The address as it will be called. Throws when it isn't one of this kind's. */
export function webhookUrl(kind: WebhookKind, address: string): URL {
  // Checked on the text itself: the parser would drop these silently, and put up with a backslash.
  if (/[\s\\\p{Cc}]/u.test(address) || !/^https:\/\//i.test(address)) return refuse(WANTED[kind]);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return refuse(WANTED[kind]);
  }
  const authority = address.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  // `user@`, also empty.
  if (authority.includes("@") || url.username !== "" || url.password !== "") return refuse(WANTED[kind]);
  const host = url.hostname;
  // What was written is what's called: no look-alike that the parser turns into an allowed name, no trailing dot,
  // and no port but the usual one.
  if (authority.toLowerCase().replace(/:443$/, "") !== host) return refuse(WANTED[kind]);
  if (url.hash !== "") return refuse(WANTED[kind]);
  if (kind === "slack") {
    return SLACK_HOSTS.has(host) && url.pathname.startsWith("/services/") && url.pathname.length > "/services/".length
      ? url
      : refuse(WANTED.slack);
  }
  if (TEAMS_OLD_HOSTS.has(host) || TEAMS_OLD_SUFFIXES.some((s) => host.endsWith(s))) {
    return refuse("this kind of Teams address no longer works: make a new one with the Workflows app in Teams and use that");
  }
  const below = TEAMS_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length && !host.startsWith("."));
  return below && url.pathname.length > 1 ? url : refuse(WANTED.teams);
}

/** The parts of a webhook address that must be masked wherever they show up on their own. */
export function webhookParts(address: string): string[] {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return [address];
  }
  const path = `${url.pathname}${url.search}`;
  // Decoded, and as written.
  const signature = url.searchParams.get("sig");
  const written = [address, url.search].map((text) => /[?&]sig=([^&#]*)/.exec(text)?.[1]);
  // Slack's last piece is the key itself. (Teams' last piece is a plain word.)
  const last = SLACK_HOSTS.has(url.hostname) ? url.pathname.split("/").filter(Boolean).at(-1) : undefined;
  return [address, url.href, path, url.pathname, url.search.slice(1), signature, ...written, last].filter(
    (part): part is string => typeof part === "string" && part.length >= 8,
  );
}
