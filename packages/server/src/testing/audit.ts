import type { Kysely } from "kysely";
import { auditLog } from "../audit/log.ts";
import { secretMasker } from "../secrets/mask.ts";
import type { DB } from "../store/tables.ts";

/** An audit log with nothing to mask, for tests that build a service on its own. */
export const testAudit = (db: Kysely<DB>, clock: { now: () => Date } = { now: () => new Date() }) =>
  auditLog({
    db,
    clock,
    mask:
      async () =>
      (extra = []) =>
        secretMasker(extra),
  });
