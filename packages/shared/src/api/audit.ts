import { z } from "zod";

/** One entry of the audit log, with the fields its hash is made of (see docs/audit.md). */
export const AuditEntry = z.strictObject({
  id: z.int(),
  at: z.string(),
  user: z.string().nullable(),
  /** `web`, `cli`, `token:<name>`, `script` or `system`. */
  via: z.string(),
  address: z.string().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  /** A JSON object, as the text that was hashed. */
  data: z.string(),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

/** Newest first; `next` is the `before` for the page after this one (null on the last). */
export const AuditPage = z.strictObject({ entries: z.array(AuditEntry), next: z.int().nullable() });
export type AuditPage = z.infer<typeof AuditPage>;

export const AuditCheck = z.strictObject({
  ok: z.boolean(),
  entries: z.int(),
  firstId: z.int().nullable(),
  lastId: z.int().nullable(),
  /** The newest entry's hash, to keep somewhere else; null when the log is empty or broken. */
  lastHash: z.string().nullable(),
  broken: z.strictObject({ id: z.int(), reason: z.string() }).nullable(),
  /** Entries up to this id were removed by retention (`auditDays`). */
  cutThrough: z.int().nullable(),
});
export type AuditCheck = z.infer<typeof AuditCheck>;

/** What the list and the export can be narrowed to: entries at or after `from` and before `to`, and exact matches. */
export const AuditFilter = z.strictObject({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  user: z.string().min(1).max(200).optional(),
  action: z.string().min(1).max(100).optional(),
  target: z.string().min(1).max(200).optional(),
});
export type AuditFilter = z.infer<typeof AuditFilter>;

export const AuditFormat = z.enum(["csv", "jsonl"]);
export type AuditFormat = z.infer<typeof AuditFormat>;

/** `GET /api/audit/export` answers with a file, so it isn't in `routes`. */
export const AUDIT_EXPORT_PATH = "/api/audit/export";
