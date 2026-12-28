import { ApiError, type Hook, type HookSpec } from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import { type Clock, iso } from "../clock.ts";
import type { HookRecord, Repos } from "../store/repos/index.ts";

/** Global hooks: listed, added and removed from settings (web UI or CLI). */
export function hooksService({
  repos,
  clock,
  newId,
  audit,
}: {
  repos: Pick<Repos, "hooks">;
  clock: Clock;
  newId: () => string;
  audit: Pick<AuditLog, "change">;
}) {
  const toHook = (h: HookRecord): Hook => ({
    id: h.id,
    on: h.spec.on,
    command: h.spec.command ?? null,
    webhook: h.spec.webhook ?? null,
    from: "global",
    createdAt: h.createdAt,
  });
  return {
    list: async () => (await repos.hooks.list()).map(toHook),
    async add(spec: HookSpec): Promise<Hook> {
      const record: HookRecord = { id: `h_${newId().replace(/-/g, "").slice(0, 10)}`, spec, createdAt: iso(clock.now()) };
      // Never the command or the address itself: both often hold a secret.
      const data = { on: spec.on, kind: spec.command === undefined ? "webhook" : "command" };
      await audit.change(async (tx, add) => {
        await tx.hooks.add(record);
        await add({ action: "hook.add", target: record.id, data });
      });
      return toHook(record);
    },
    async remove(id: string): Promise<void> {
      await audit.change(async (tx, add) => {
        if (!(await tx.hooks.delete(id))) throw new ApiError("not_found", `no hook ${id}`);
        await add({ action: "hook.delete", target: id });
      });
    },
  };
}
export type HooksService = ReturnType<typeof hooksService>;
