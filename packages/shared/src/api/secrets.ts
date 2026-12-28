import { z } from "zod";
import { Name } from "../names.ts";

const Iso = z.iso.datetime();

export const SecretScope = z.enum(["global", "group", "profile"]);
export type SecretScope = z.infer<typeof SecretScope>;

/** Names people give secrets: `login-password`, `api_key`, `app.token`. */
export const SecretName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use 1–64 letters, digits, dots, underscores or dashes, starting with a letter or digit");
export type SecretName = z.infer<typeof SecretName>;

/** Metadata for a stored secret. Never includes the secret value. */
export const SecretSummary = z.strictObject({
  name: SecretName,
  scope: SecretScope,
  /** Group or profile name; null for global secrets. */
  scopeName: Name.nullable(),
  /** True when listing a group or profile and this secret comes from a broader scope. */
  inherited: z.boolean(),
  sites: z.array(z.string()),
  createdAt: Iso,
  updatedAt: Iso,
  lastUsedAt: Iso.nullable(),
});
export type SecretSummary = z.infer<typeof SecretSummary>;

export const SecretSetResult = z.strictObject({
  secret: SecretSummary,
  warnings: z.array(z.string()),
});
export type SecretSetResult = z.infer<typeof SecretSetResult>;

/** Name and allowed sites of a secret that can be filled in a run via `fillSecret`. Never includes the value. */
export const RunSecret = z.strictObject({
  name: SecretName,
  sites: z.array(z.string()).min(1),
});
export type RunSecret = z.infer<typeof RunSecret>;
