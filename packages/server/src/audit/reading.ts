/** Reading the log: the team feature. Writing never asks for a licence; this always does. */
import { ApiError, type AuditCheck, type AuditFilter, type AuditFormat, type AuditPage } from "@baton/shared";
import type { LicenceService } from "../licence/service.ts";
import type { AuditRow } from "./chain.ts";
import { csvHeader, csvLine, jsonLine } from "./export.ts";
import type { AuditLog } from "./log.ts";

const DEFAULT_PAGE = 100;

/** Times as the log writes them, so that comparing the texts compares the times. */
const normalized = ({ from, to, ...rest }: AuditFilter): AuditFilter => ({
  ...rest,
  ...(from === undefined ? {} : { from: new Date(from).toISOString() }),
  ...(to === undefined ? {} : { to: new Date(to).toISOString() }),
});

export function auditReading({ audit, licence }: { audit: AuditLog; licence: Pick<LicenceService, "has"> }) {
  function requireLicence(): void {
    if (!licence.has("team")) throw new ApiError("forbidden", "reading the audit log needs a team licence (it is written all the same)");
  }

  return {
    async list({
      before,
      limit = DEFAULT_PAGE,
      ...filter
    }: AuditFilter & { before?: number | undefined; limit?: number | undefined }): Promise<AuditPage> {
      requireLicence();
      const rows = await audit.page(normalized(filter), { before, limit: limit + 1 });
      const entries = rows.slice(0, limit);
      return { entries, next: rows.length > limit ? (entries.at(-1)?.id ?? null) : null };
    },

    async check(): Promise<AuditCheck> {
      requireLicence();
      return audit.check();
    },

    /** The file, a batch of lines at a time, oldest first. Who took a copy is recorded before any of it is read. */
    async export(format: AuditFormat, filter: AuditFilter): Promise<AsyncGenerator<string>> {
      requireLicence();
      const narrowed = normalized(filter);
      await audit.record({ action: "audit.export", data: { format, ...narrowed } });
      const line: (row: AuditRow) => string = format === "csv" ? csvLine : jsonLine;
      return (async function* () {
        if (format === "csv") yield csvHeader;
        for await (const rows of audit.walk(narrowed)) yield rows.map(line).join("");
      })();
    },
  };
}
export type AuditReading = ReturnType<typeof auditReading>;
