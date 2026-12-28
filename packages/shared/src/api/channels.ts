/** Channels: where Baton sends a short message when a run needs someone, or ends. */
import { z } from "zod";
import { Name } from "../names.ts";

export const ChannelKind = z.enum(["slack", "teams", "email"]);
export type ChannelKind = z.infer<typeof ChannelKind>;

export const ChannelEvent = z.enum(["needs_takeover", "failed", "parked", "done"]);
export type ChannelEvent = z.infer<typeof ChannelEvent>;

/** What a channel follows when nothing else is said. */
export const DEFAULT_CHANNEL_EVENTS: ChannelEvent[] = ["needs_takeover", "failed", "parked"];

/** Characters that would end a line or an address part in SMTP or a mail header are refused everywhere. */
const PLAIN = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;

/** One mail address, without a display name. ASCII only, so no server has to support anything more. */
export const MailAddress = z
  .string()
  .max(254)
  .regex(
    /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/,
    "not a mail address",
  );

/** `starttls`: the connection starts in the clear and must change to TLS. `tls`: TLS from the first byte (port 465). */
export const MailSecurity = z.enum(["starttls", "tls"]);
export type MailSecurity = z.infer<typeof MailSecurity>;

const MailHost = z
  .string()
  .max(253)
  .regex(/^[A-Za-z0-9.:-]+$/, "give the mail server's name or address");

export const EmailInput = z.strictObject({
  host: MailHost,
  /** Default: 465 with `tls`, 587 with `starttls`. */
  port: z.int().min(1).max(65_535).optional(),
  security: MailSecurity,
  user: z.string().min(1).max(254).regex(PLAIN, "no line breaks or control characters").optional(),
  password: z.string().min(4).max(1000).regex(PLAIN, "no line breaks or control characters").optional(),
  from: MailAddress,
  to: z.array(MailAddress).min(1).max(20),
});
export type EmailInput = z.infer<typeof EmailInput>;

const ChannelRules = {
  events: z.array(ChannelEvent).min(1),
  /** Only runs of profiles in these groups, or of these profiles; both empty: every run. */
  groups: z.array(Name).max(100),
  profiles: z.array(Name).max(100),
  /** Put a takeover link in the message about a run that needs a takeover, instead of the run's address. */
  takeoverLink: z.boolean(),
};

/** The webhook's address and the mail password are only ever sent in: nothing gives them back. */
const WebhookAddress = z.string().min(1).max(2000);

export const ChannelAdd = z.strictObject({
  name: Name,
  kind: ChannelKind,
  events: ChannelRules.events.optional(),
  groups: ChannelRules.groups.optional(),
  profiles: ChannelRules.profiles.optional(),
  takeoverLink: ChannelRules.takeoverLink.optional(),
  /** For `slack` and `teams`. */
  webhook: WebhookAddress.optional(),
  /** For `email`. */
  email: EmailInput.optional(),
});
export type ChannelAdd = z.infer<typeof ChannelAdd>;

export const ChannelChange = z.strictObject({
  events: ChannelRules.events.optional(),
  groups: ChannelRules.groups.optional(),
  profiles: ChannelRules.profiles.optional(),
  takeoverLink: ChannelRules.takeoverLink.optional(),
  webhook: WebhookAddress.optional(),
  /** Replaces the mail settings. Without a password the stored one stays, only while server, user and security do. */
  email: EmailInput.optional(),
  /** True: send nothing until resumed. False: resume, also after failures. */
  paused: z.boolean().optional(),
});
export type ChannelChange = z.infer<typeof ChannelChange>;

export const ChannelSummary = z.strictObject({
  id: z.string(),
  name: Name,
  kind: ChannelKind,
  ...ChannelRules,
  /** Only some runs: also true when every group and profile it was limited to is gone, and it hears of none. */
  limited: z.boolean(),
  /** The host of a webhook's address; the rest of it is the secret. */
  webhookHost: z.string().nullable(),
  email: z
    .strictObject({
      host: z.string(),
      port: z.int(),
      security: MailSecurity,
      user: z.string().nullable(),
      from: z.string(),
      to: z.array(z.string()),
      hasPassword: z.boolean(),
    })
    .nullable(),
  /** Why nothing is sent: `failures` after too many in a row, `user` when someone paused it. */
  paused: z.strictObject({ at: z.string(), why: z.enum(["user", "failures"]) }).nullable(),
  /** Messages that didn't arrive, in a row. */
  failures: z.int(),
  lastSentAt: z.string().nullable(),
  /** What the last failure was, in Baton's words. */
  lastError: z.string().nullable(),
  createdAt: z.string(),
});
export type ChannelSummary = z.infer<typeof ChannelSummary>;

/** A test message either arrived at the service or didn't. */
export const ChannelTestResult = z.strictObject({ ok: z.boolean(), error: z.string().nullable() });
export type ChannelTestResult = z.infer<typeof ChannelTestResult>;
