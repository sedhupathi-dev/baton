import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { ACTIVE_RUN_STATUSES, ApiError, type Automation } from "@baton/shared";
import { currentActor, SYSTEM } from "../audit/actor.ts";
import type { AuditLog } from "../audit/log.ts";
import { type Clock, iso } from "../clock.ts";
import type { EventBus } from "../events/bus.ts";
import type { AutomationRecord, Repos } from "../store/repos/index.ts";
import type { RunProcessLauncher } from "./processes.ts";
import { MANUAL_NAME } from "./runner/manual.ts";

export type AutomationsDeps = {
  repos: Pick<Repos, "automations" | "runs">;
  processes: Pick<RunProcessLauncher, "describe">;
  events: EventBus;
  clock: Clock;
  audit: Pick<AuditLog, "change">;
};

const toAutomation = (a: AutomationRecord): Automation => ({ ...a });

/** Automation files registered by path. Baton reads them in a separate process; the server never loads them. */
export function automationsService({ repos, processes, events, clock, audit }: AutomationsDeps) {
  /** Stores it with its entry; what baton reads again by itself (at start) isn't anybody's change. */
  async function put(record: AutomationRecord, action: "automation.add" | "automation.reload"): Promise<void> {
    if (currentActor() === SYSTEM) return repos.automations.put(record);
    await audit.change(async (tx, add) => {
      await tx.automations.put(record);
      await add({ action, target: record.name, data: { path: record.path, ...(record.error === null ? {} : { loaded: false }) } });
    });
  }

  async function requireAutomation(name: string): Promise<AutomationRecord> {
    const a = await repos.automations.get(name);
    if (!a) throw new ApiError("not_found", `no automation named ${name}`);
    return a;
  }

  async function read(path: string) {
    if (!(await stat(path).catch(() => null))?.isFile()) throw new ApiError("invalid", `no file at ${path} (on the server's machine)`);
    try {
      return await processes.describe(path);
    } catch (e) {
      throw new ApiError("invalid", `${path} didn't load: ${(e as Error).message}`);
    }
  }

  return {
    list: async () => (await repos.automations.list()).map(toAutomation),
    get: async (name: string) => toAutomation(await requireAutomation(name)),

    async add(path: string): Promise<Automation> {
      if (!isAbsolute(path)) throw new ApiError("invalid", `give the file's absolute path, not ${path}`);
      const file = resolve(path);
      const info = await read(file);
      if (info.name === MANUAL_NAME)
        throw new ApiError("conflict", `"${MANUAL_NAME}" is baton's own automation (for manual runs); give yours another name`);
      const existing = await repos.automations.get(info.name);
      if (existing && existing.path !== file) {
        throw new ApiError("conflict", `an automation named ${info.name} is already registered from ${existing.path}`);
      }
      const other = await repos.automations.byPath(file);
      if (other && other.name !== info.name) {
        throw new ApiError("conflict", `${file} is registered as ${other.name}; remove that first to rename it`);
      }
      const now = iso(clock.now());
      const record: AutomationRecord = { name: info.name, path: file, addedAt: existing?.addedAt ?? now, loadedAt: now, info, error: null };
      await put(record, existing ? "automation.reload" : "automation.add");
      await events.emit(existing ? "automation.reloaded" : "automation.added", info.name, { path: file, steps: info.steps.length });
      return toAutomation(record);
    },

    /** Reads the file again. A file that doesn't load any more is kept with its error, so the web UI can show it. */
    async reload(name: string): Promise<Automation> {
      const a = await requireAutomation(name);
      const now = iso(clock.now());
      try {
        const info = await read(a.path);
        if (info.name !== a.name)
          throw new ApiError("invalid", `the file now names itself ${info.name}; remove ${a.name} and add the file again`);
        const record = { ...a, loadedAt: now, info, error: null };
        await put(record, "automation.reload");
        await events.emit("automation.reloaded", name, { path: a.path, steps: info.steps.length });
        return toAutomation(record);
      } catch (e) {
        const message = (e as Error).message;
        await put({ ...a, loadedAt: now, info: null, error: message }, "automation.reload");
        throw e;
      }
    },

    /** Reads every registered file again (at server start, so details always match this version of baton). */
    async reloadAll(onError: (name: string, e: unknown) => void): Promise<void> {
      for (const a of await repos.automations.list()) {
        try {
          await this.reload(a.name);
        } catch (e) {
          onError(a.name, e);
        }
      }
    },

    async remove(name: string): Promise<void> {
      await requireAutomation(name);
      const active = await repos.runs.countForAutomation(name, ACTIVE_RUN_STATUSES);
      if (active > 0) throw new ApiError("conflict", `${name} has ${active} queued, running or waiting runs; stop them first`);
      await audit.change(async (tx, add) => {
        await tx.automations.delete(name);
        await add({ action: "automation.delete", target: name });
      });
      await events.emit("automation.removed", name, {});
    },
  };
}
export type AutomationsService = ReturnType<typeof automationsService>;
