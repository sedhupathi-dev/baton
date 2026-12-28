import { z } from "zod";

const Iso = z.iso.datetime();

/** What a licence key says, under its signature. */
export const LicencePayload = z.strictObject({
  id: z.string().min(1).max(100),
  /** Which public key checks it. */
  keyId: z.string().min(1).max(100),
  /** A name to show. */
  holder: z.string().min(1).max(200),
  plan: z.literal("team"),
  seats: z.int().min(1),
  issuedAt: Iso,
  expiresAt: Iso,
  /** Days the team features keep working after `expiresAt`. */
  graceDays: z.int().min(0).max(90),
});
export type LicencePayload = z.infer<typeof LicencePayload>;

export type LicencePlan = LicencePayload["plan"];

export const LicenceState = z.enum(["none", "valid", "grace", "expired", "invalid"]);
export type LicenceState = z.infer<typeof LicenceState>;

/** The server's licence, as it stands now. Never includes the key itself. */
export const LicenceStatus = z.strictObject({
  state: LicenceState,
  /** Why it's `invalid`; null otherwise. */
  reason: z.string().nullable(),
  /** Null when there's none, or the key's contents can't be trusted. */
  licence: LicencePayload.extend({ graceEndsAt: Iso }).nullable(),
});
export type LicenceStatus = z.infer<typeof LicenceStatus>;
