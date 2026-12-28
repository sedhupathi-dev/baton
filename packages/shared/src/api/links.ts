/** Takeover links: one waiting run, handed to whoever has the link. */
import { z } from "zod";

/** The part of a link's address after `#`: 32 random bytes. */
export const LinkSecret = z.string().min(1).max(100);

export const LinkCreated = z.strictObject({ id: z.string(), url: z.string(), expiresAt: z.string() });
export type LinkCreated = z.infer<typeof LinkCreated>;

/** A link that can still be used (`open`), or whose session is still running (`in_use`). */
export const LinkSummary = z.strictObject({
  id: z.string(),
  runId: z.string(),
  automation: z.string(),
  profile: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  state: z.enum(["open", "in_use"]),
  /** Who used it; null while open. */
  usedBy: z.string().nullable(),
  sessionUntil: z.string().nullable(),
});
export type LinkSummary = z.infer<typeof LinkSummary>;

/** What a link's page shows before its button is pressed. */
/** The session a link's button gave: one run, until a time. */
export const LinkSessionInfo = z.strictObject({
  runId: z.string(),
  profile: z.string(),
  /** How it shows up as the run's controller. */
  name: z.string(),
  until: z.string(),
  /** Someone signed in for it: it may do what an operator may on the run. */
  signedIn: z.boolean(),
});
export type LinkSessionInfo = z.infer<typeof LinkSessionInfo>;

export const LinkInfo = z.strictObject({
  automation: z.string(),
  profile: z.string(),
  reason: z.string().nullable(),
  /** The button needs a name and password first. */
  needsSignIn: z.boolean(),
  /** Who this browser is signed in as, if it is. */
  signedInAs: z.string().nullable(),
  /** Someone holds the run right now. */
  controlled: z.boolean(),
  /** This browser still has the session this very link gave. */
  session: LinkSessionInfo.nullable(),
});
export type LinkInfo = z.infer<typeof LinkInfo>;
