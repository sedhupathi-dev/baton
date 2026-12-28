import { z } from "zod";

export const UserRole = z.enum(["admin", "developer", "operator"]);
export type UserRole = z.infer<typeof UserRole>;

/** A user's name. Two names that differ only in upper and lower case are the same user. */
export const UserName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "use 1–63 letters, digits, dots, dashes and underscores, starting with a letter or digit");

/** Longer passwords aren't taken, to set or to sign in with. */
export const MAX_PASSWORD_LENGTH = 1024;

export const User = z.strictObject({
  name: z.string(),
  role: UserRole,
  createdAt: z.iso.datetime(),
  disabled: z.boolean(),
});
export type User = z.infer<typeof User>;

/** Who is calling. `name` is null for the baton machine's owner: the local socket without a token. */
export const Me = z.strictObject({ name: z.string().nullable(), role: UserRole });
export type Me = z.infer<typeof Me>;
