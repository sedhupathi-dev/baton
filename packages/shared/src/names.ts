import { z } from "zod";

/** Names people type for groups and profiles: `team`, `acct-a`. */
export const Name = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "use 1–63 lowercase letters, digits and dashes, starting with a letter or digit");
export type Name = z.infer<typeof Name>;
