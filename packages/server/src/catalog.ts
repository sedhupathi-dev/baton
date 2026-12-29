import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentAccess,
  ApiError,
  type Event,
  effectiveGlobal,
  formatProxy,
  GlobalOverrides,
  type Group,
  PROXY_KEYS,
  type Profile,
  type ProfileDetail,
  parseProxy,
  resolveScoped,
  ScopedOverrides,
  type Settings,
  type TrashItem,
} from "@baton/shared";
import type { z } from "zod";
import type { AuditLog } from "./audit/log.ts";
import type { BrowserManager } from "./browser/manager.ts";
import { addMinutes, type Clock, iso } from "./clock.ts";
import type { HomePaths } from "./config/home.ts";
import type { EventBus } from "./events/bus.ts";
import type { LicenceService } from "./licence/service.ts";
import { validateAgentUploadDir } from "./runs/agent-upload.ts";
import type { SecretsService } from "./secrets/service.ts";
import type { GroupRecord, ProfileRecord, Repos, TrashRecord } from "./store/repos/index.ts";

export type SettingsPatch<T> = { set?: Partial<T> | undefined; unset?: string[] | undefined };

/** Applies a patch (set some keys, remove others) and validates the result with the scope's schema. */
export function applyPatch<S extends z.ZodObject>(schema: S, current: z.output<S>, patch: SettingsPatch<z.output<S>>): z.output<S> {
  const next: Record<string, unknown> = { ...current, ...patch.set };
  for (const key of patch.unset ?? []) delete next[key];
  const parsed = schema.safeParse(next);
  if (!parsed.success)
    throw new ApiError("invalid", `invalid settings: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

const NEEDS_LICENCE = "a proxy needs a team licence to be set or changed; one that's already set goes on being used";

/** For the audit log: what each changed setting was and is now (null: not set at this level). */
function settingChanges(before: object, after: object, patch: SettingsPatch<object>): Record<string, [unknown, unknown]> {
  const was = before as Record<string, unknown>;
  const is = after as Record<string, unknown>;
  // Unsetting the proxy takes what belongs to it, which the patch doesn't name.
  const taken = PROXY_KEYS.filter((k) => JSON.stringify(was[k]) !== JSON.stringify(is[k]));
  const keys = [...new Set([...Object.keys(patch.set ?? {}), ...(patch.unset ?? []), ...taken])];
  return Object.fromEntries(keys.map((k) => [k, [was[k] ?? null, is[k] ?? null]]));
}

export type CatalogDeps = {
  repos: Repos;
  browsers: Pick<BrowserManager, "list" | "isOpen">;
  events: EventBus;
  clock: Clock;
  paths: HomePaths;
  newId: () => string;
  secrets: Pick<SecretsService, "deleteForScope" | "forgetMaskers">;
  licence: Pick<LicenceService, "has">;
  audit: Pick<AuditLog, "change">;
};

/** Groups, profiles, settings and the trash. */
export function catalogService({ repos, browsers, events, clock, paths, newId, secrets, licence, audit }: CatalogDeps) {
  const toGroup = (g: GroupRecord): Group => ({ name: g.name, createdAt: g.createdAt, profiles: g.profiles, settings: g.settings });

  /**
   * A group's or profile's settings with a change applied to their proxy. Taking the proxy away takes what belongs
   * to it, which is always allowed; setting or changing any of it needs a licence.
   */
  function scopedPatch(current: ScopedOverrides, patch: SettingsPatch<ScopedOverrides>): ScopedOverrides {
    const set = PROXY_KEYS.some((key) => patch.set?.[key] !== undefined);
    if (set && !licence.has("team")) throw new ApiError("forbidden", NEEDS_LICENCE);
    const unset = patch.unset?.includes("proxy") ? [...patch.unset, ...PROXY_KEYS] : patch.unset;
    const next = applyPatch(ScopedOverrides, current, { set: patch.set, unset });
    if (set || patch.unset?.some((key) => (PROXY_KEYS as readonly string[]).includes(key))) checkProxy(next);
    const keeping = current.proxySecret !== undefined && next.proxySecret !== undefined;
    if (keeping && patch.set?.proxySecret === undefined && addressChanged(current.proxy, next.proxy)) {
      throw new ApiError(
        "invalid",
        "invalid settings: the proxy's address changes, and the password stored for it (proxySecret) would be sent to " +
          `the new one. To send it there, set proxySecret=${current.proxySecret} in the same change; otherwise unset ` +
          "proxySecret first.",
      );
    }
    return next;
  }

  /** Another scheme, host or port. A stored value that can't be taken apart counts as another one. */
  function addressChanged(before: string | undefined, after: string | undefined): boolean {
    const address = (proxy: string | undefined) => {
      try {
        return proxy === undefined ? undefined : formatProxy(parseProxy(proxy));
      } catch {
        return proxy;
      }
    };
    return address(before) !== address(after);
  }

  function checkProxy({ proxy, proxySecret, proxyBypass }: ScopedOverrides): void {
    const refuse = (why: string) => {
      throw new ApiError("invalid", `invalid settings: ${why}`);
    };
    if (proxy === undefined) {
      if (proxySecret !== undefined || proxyBypass?.length) refuse("proxySecret and proxyBypass belong to a proxy: set proxy here too");
    } else if (proxySecret !== undefined && parseProxy(proxy).scheme === "socks5") {
      refuse("Chrome can't give a name and password to a SOCKS5 proxy: use an http:// or https:// one, or unset proxySecret");
    }
  }

  /** `from`: a transaction's repositories, where what's read must still hold when it's written. */
  async function requireGroup(name: string, from: Repos = repos): Promise<GroupRecord> {
    const g = await from.groups.byName(name);
    if (!g) throw new ApiError("not_found", `no group named ${name}`);
    return g;
  }
  async function requireProfile(name: string, from: Repos = repos): Promise<ProfileRecord> {
    const p = await from.profiles.byName(name);
    if (!p) throw new ApiError("not_found", `no profile named ${name}`);
    return p;
  }

  /** Profiles with their settings as they apply. */
  async function toDetails(profiles: readonly ProfileRecord[]): Promise<ProfileDetail[]> {
    const [open, global, groups] = await Promise.all([browsers.list(), repos.settings.getGlobal(), repos.groups.list()]);
    const settingsOf = new Map(groups.map((g) => [g.id, g.settings]));
    return profiles.map((p) => {
      const effective = resolveScoped(global, settingsOf.get(p.groupId) ?? {}, p.settings);
      return {
        name: p.name,
        group: p.groupName,
        createdAt: p.createdAt,
        settings: p.settings,
        browser: open.find((b) => b.profile === p.name) ?? null,
        about: effective.about.value,
        agentAccess: effective.agentAccess.value,
        effective,
      };
    });
  }
  async function toDetail(p: ProfileRecord): Promise<ProfileDetail> {
    const [detail] = await toDetails([p]);
    if (!detail) throw new ApiError("not_found", `no profile named ${p.name}`);
    return detail;
  }

  const toTrashItem = (t: TrashRecord): TrashItem => ({
    id: t.id,
    profile: t.profileName,
    group: t.groupName,
    deletedAt: t.deletedAt,
    purgeAfter: t.purgeAfter,
  });

  /** Forgets a trashed profile's row, with the entry about it. */
  const forget = (t: TrashRecord, reason: string) =>
    audit.change(async (tx, record) => {
      await tx.trash.delete(t.id);
      await record({ action: "trash.delete", target: t.profileName, data: { id: t.id, reason } });
    });

  return {
    async settings(): Promise<Settings> {
      const stored = await repos.settings.getGlobal();
      return { stored, effective: effectiveGlobal(stored) };
    },
    async patchSettings(patch: SettingsPatch<GlobalOverrides>): Promise<Settings> {
      if (patch.set?.agentUploadDir !== undefined && patch.set.agentUploadDir !== null) {
        applyPatch(GlobalOverrides, await repos.settings.getGlobal(), patch);
        await validateAgentUploadDir(patch.set.agentUploadDir, paths.home);
      }
      const next = await audit.change(async (tx, record) => {
        const before = await tx.settings.getGlobal();
        const after = applyPatch(GlobalOverrides, before, patch);
        await tx.settings.setGlobal(after);
        await record({ action: "settings.change", data: { changes: settingChanges(before, after, patch) } });
        return after;
      });
      await events.emit("settings.changed", null, { scope: "global", set: patch.set ?? {}, unset: patch.unset ?? [] });
      return { stored: next, effective: effectiveGlobal(next) };
    },

    async groups(): Promise<Group[]> {
      return (await repos.groups.list()).map(toGroup);
    },
    async group(name: string): Promise<Group> {
      return toGroup(await requireGroup(name));
    },
    async createGroup(name: string, settings: ScopedOverrides = {}): Promise<Group> {
      if (await repos.groups.byName(name)) throw new ApiError("conflict", `a group named ${name} already exists`);
      await audit.change(async (tx, record) => {
        const checked = scopedPatch({}, { set: ScopedOverrides.parse(settings) });
        await tx.groups.create({ id: newId(), name, createdAt: iso(clock.now()), settings: checked });
        await record({ action: "group.create", target: name, data: { settings: checked } });
      });
      secrets.forgetMaskers();
      await events.emit("group.created", name);
      return toGroup(await requireGroup(name));
    },
    async patchGroup(name: string, patch: SettingsPatch<ScopedOverrides>): Promise<Group> {
      // Read and written in one transaction: of two changes at once, neither is lost. A refused one leaves no entry.
      await audit.change(async (tx, record) => {
        const g = await requireGroup(name, tx);
        const next = scopedPatch(g.settings, patch);
        await tx.groups.setSettings(g.id, next);
        await record({ action: "group.change", target: name, data: { changes: settingChanges(g.settings, next, patch) } });
      });
      secrets.forgetMaskers();
      await events.emit("settings.changed", name, { scope: "group", set: patch.set ?? {}, unset: patch.unset ?? [] });
      return toGroup(await requireGroup(name));
    },
    async deleteGroup(name: string): Promise<void> {
      const g = await requireGroup(name);
      if (g.profiles > 0) throw new ApiError("conflict", `group ${name} still has ${g.profiles} profile(s); move or delete them first`);
      await secrets.deleteForScope("group", g.id);
      await audit.change(async (tx, record) => {
        await tx.groups.delete(g.id);
        await record({ action: "group.delete", target: name });
      });
      await events.emit("group.deleted", name);
    },

    async profiles(groupName?: string): Promise<Profile[]> {
      const groupId = groupName ? (await requireGroup(groupName)).id : undefined;
      return (await toDetails(await repos.profiles.list(groupId))).map(({ effective: _effective, ...profile }) => profile);
    },
    /** The ids of the profiles agent tokens may know about. */
    async idsForAgents(): Promise<string[]> {
      const all = await repos.profiles.list();
      const details = await toDetails(all);
      return all.filter((_, i) => details[i]?.agentAccess !== "none").map((p) => p.id);
    },
    /** What agent tokens may do with this profile; null when there's none like that (any more). */
    async agentAccess(profile: { id: string } | { name: string }): Promise<AgentAccess | null> {
      const p = "id" in profile ? await repos.profiles.byId(profile.id) : await repos.profiles.byName(profile.name);
      return p ? (await toDetail(p)).effective.agentAccess.value : null;
    },
    async profile(name: string): Promise<ProfileDetail> {
      return toDetail(await requireProfile(name));
    },
    async createProfile(name: string, groupName: string, settings: ScopedOverrides = {}): Promise<ProfileDetail> {
      if (await repos.profiles.byName(name)) throw new ApiError("conflict", `a profile named ${name} already exists`);
      const group = await requireGroup(groupName);
      const id = newId();
      await audit.change(async (tx, record) => {
        const checked = scopedPatch({}, { set: ScopedOverrides.parse(settings) });
        await tx.profiles.create({ id, name, groupId: group.id, createdAt: iso(clock.now()), settings: checked });
        await record({ action: "profile.create", target: name, data: { group: groupName, settings: checked } });
        // Only for a profile that isn't refused.
        await mkdir(paths.profileDir(id), { recursive: true, mode: 0o700 });
      });
      secrets.forgetMaskers();
      await events.emit("profile.created", name, { group: groupName });
      return toDetail(await requireProfile(name));
    },
    async patchProfile(name: string, patch: SettingsPatch<ScopedOverrides> & { group?: string | undefined }): Promise<ProfileDetail> {
      await audit.change(async (tx, record) => {
        const p = await requireProfile(name, tx);
        const groupId = patch.group !== undefined ? (await requireGroup(patch.group, tx)).id : undefined;
        const next = scopedPatch(p.settings, patch);
        await tx.profiles.update(p.id, { ...(groupId ? { groupId } : {}), settings: next });
        const moved = patch.group === undefined ? {} : { group: [p.groupName, patch.group] };
        await record({ action: "profile.change", target: name, data: { ...moved, changes: settingChanges(p.settings, next, patch) } });
      });
      secrets.forgetMaskers();
      await events.emit("profile.changed", name, { group: patch.group ?? null, set: patch.set ?? {}, unset: patch.unset ?? [] });
      return toDetail(await requireProfile(name));
    },
    /** Moves the profile's browser data to the trash; it's purged after the retention period. */
    async deleteProfile(name: string): Promise<TrashItem> {
      const p = await requireProfile(name);
      if (await browsers.isOpen(p.id)) throw new ApiError("conflict", `the browser of ${name} is open; close it first`);
      const now = clock.now();
      const retentionDays = effectiveGlobal(await repos.settings.getGlobal()).retentionDays;
      const record: TrashRecord = {
        id: newId(),
        profileId: p.id,
        profileName: p.name,
        groupName: p.groupName,
        settings: p.settings,
        path: join(paths.trash, p.id),
        deletedAt: iso(now),
        purgeAfter: iso(addMinutes(now, retentionDays * 24 * 60)),
      };
      await mkdir(paths.trash, { recursive: true, mode: 0o700 });
      await mkdir(paths.profileDir(p.id), { recursive: true });
      await audit.change(async (tx, add) => {
        await tx.trash.add(record);
        await tx.profiles.delete(p.id);
        await add({ action: "profile.delete", target: name, data: { group: p.groupName, trash: record.id } });
        // Last: if the folder can't be moved, nothing changed.
        await rename(paths.profileDir(p.id), record.path);
      });
      await events.emit("profile.deleted", name, { trash: record.id });
      return toTrashItem(record);
    },

    async events(after?: number, limit?: number): Promise<Event[]> {
      return repos.events.list({ ...(after !== undefined ? { after } : {}), limit: Math.min(limit ?? 100, 1000) });
    },

    async trash(): Promise<TrashItem[]> {
      return (await repos.trash.list()).map(toTrashItem);
    },
    async restore(id: string): Promise<ProfileDetail> {
      const t = await repos.trash.get(id);
      if (!t) throw new ApiError("not_found", `nothing in the trash with id ${id}`);
      if (await repos.profiles.byName(t.profileName))
        throw new ApiError("conflict", `a profile named ${t.profileName} exists again; rename or delete it first`);
      const group = await repos.groups.byName(t.groupName);
      if (!group) throw new ApiError("conflict", `group ${t.groupName} no longer exists; create it first, then restore`);
      await audit.change(async (tx, record) => {
        await tx.profiles.create({
          id: t.profileId,
          name: t.profileName,
          groupId: group.id,
          createdAt: t.deletedAt,
          settings: t.settings,
        });
        await tx.trash.delete(t.id);
        await record({ action: "trash.restore", target: t.profileName, data: { id: t.id, group: t.groupName } });
        await rename(t.path, paths.profileDir(t.profileId));
      });
      secrets.forgetMaskers();
      await events.emit("profile.restored", t.profileName);
      return toDetail(await requireProfile(t.profileName));
    },
    async removeFromTrash(id: string): Promise<void> {
      const t = await repos.trash.get(id);
      if (!t) throw new ApiError("not_found", `nothing in the trash with id ${id}`);
      await secrets.deleteForScope("profile", t.profileId);
      await rm(t.path, { recursive: true, force: true });
      await forget(t, "removed on request");
      await events.emit("trash.purged", t.profileName, { reason: "removed on request" });
    },
    async emptyTrash(): Promise<number> {
      const all = await repos.trash.list();
      for (const t of all) {
        await secrets.deleteForScope("profile", t.profileId);
        await rm(t.path, { recursive: true, force: true });
        await forget(t, "trash emptied");
      }
      if (all.length) await events.emit("trash.purged", null, { reason: "trash emptied", count: all.length });
      return all.length;
    },
    /** Daily: trash and events older than the retention period. */
    async purgeExpired(): Promise<void> {
      const now = clock.now();
      for (const t of await repos.trash.due(iso(now))) {
        await secrets.deleteForScope("profile", t.profileId);
        await rm(t.path, { recursive: true, force: true });
        await forget(t, "retention period over");
        await events.emit("trash.purged", t.profileName, { reason: "retention period over" });
      }
      const retentionDays = effectiveGlobal(await repos.settings.getGlobal()).retentionDays;
      await repos.events.purgeBefore(iso(addMinutes(now, -retentionDays * 24 * 60)));
    },
  };
}
export type CatalogService = ReturnType<typeof catalogService>;
