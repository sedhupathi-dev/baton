import { ApiError, SecretScope, type SecretSetResult, type SecretSummary } from "@baton/shared";
import type { AuditEntry, AuditLog } from "../audit/log.ts";
import { webhookParts } from "../channels/address.ts";
import { type Clock, iso } from "../clock.ts";
import type { EventBus } from "../events/bus.ts";
import type { Repos, ScopeTarget, SecretRecord } from "../store/repos/index.ts";
import { decryptSecret, encryptSecret, SecretCryptoError } from "./crypto.ts";
import { type KeyManager, SecretKeyError } from "./key.ts";
import { mergeScopedSecrets, pickSecret } from "./lookup.ts";
import { type Masker, MIN_MASKABLE_SECRET_LENGTH, secretMasker } from "./mask.ts";
import { InvalidSiteError, normalizeSites } from "./sites.ts";

export type SecretsScopeFilter = {
  group?: string | undefined;
  profile?: string | undefined;
};

export type SecretSetInput = SecretsScopeFilter & {
  name: string;
  value?: string | undefined;
  sites?: string[] | undefined;
};

/** Server-only resolved secret with decrypted value. Never returned from any HTTP route. */
export type ResolvedSecret = {
  name: string;
  value: string;
  sites: string[];
  scope: SecretScope;
  scopeName: string | null;
};

export type SecretIdentity = { scope: SecretScope; scopeName: string | null; updatedAt: string };

export type SecretsDeps = {
  repos: Repos;
  keyManager: KeyManager;
  events: EventBus;
  clock: Clock;
  newId: () => string;
  audit: Pick<AuditLog, "change">;
};

type ResolvedScope = {
  scope: SecretScope;
  scopeId: string;
  scopeName: string | null;
  groupId?: string;
  groupName?: string;
};

function rethrowSafe(err: unknown): never {
  if (err instanceof ApiError) throw err;
  if (err instanceof InvalidSiteError) throw new ApiError("invalid", err.message);
  if (err instanceof SecretKeyError || err instanceof SecretCryptoError) throw new ApiError("internal", err.message);
  throw new ApiError("internal", "could not complete secret operation");
}

/** For what leaves this module: a secret of Baton's own has no place in any answer, so one here is a fault. */
const apiScope = (scope: SecretRecord["scope"]): SecretScope => SecretScope.parse(scope);

function toSummary(r: SecretRecord, scopeName: string | null, inherited: boolean): SecretSummary {
  return {
    name: r.name,
    scope: apiScope(r.scope),
    scopeName,
    inherited,
    sites: r.sites,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastUsedAt: r.lastUsedAt,
  };
}

type CachedMasker = { values: Set<string>; mask: Masker };

/** Manages encrypted secrets across global, group, and profile scopes. */
export function secretsService({ repos, keyManager, events, clock, newId, audit }: SecretsDeps) {
  // Maskers are asked for on every log line. Any change to a secret empties the cache; `changes` keeps a masker
  // that was being built meanwhile out of it.
  const maskers = new Map<string, CachedMasker>();
  let changes = 0;
  function forgetMaskers(): void {
    changes++;
    maskers.clear();
  }

  /** Names that any group or profile uses as its proxy's `name:password`. */
  async function proxySecretNames(): Promise<Set<string>> {
    const levels = [...(await repos.groups.list()), ...(await repos.profiles.list())];
    return new Set(levels.flatMap((l) => (l.settings.proxySecret ? [l.settings.proxySecret] : [])));
  }

  /** Throws (and caches nothing) when the key can't be read. */
  async function decryptAll(rows: SecretRecord[]): Promise<string[]> {
    if (rows.length === 0) return [];
    try {
      const loaded = await keyManager.getForRead();
      const proxies = await proxySecretNames();
      return rows.flatMap((r) => {
        keyManager.assertMatches(loaded, r.keyId);
        const value = decryptSecret({ nonce: r.nonce, ciphertext: r.ciphertext, tag: r.tag }, loaded.key, {
          scope: r.scope,
          scopeId: r.scopeId,
          name: r.name,
        });
        // A webhook's address can show up without its host.
        if (r.scope === "system") return value.startsWith("https://") ? webhookParts(value) : [value];
        // A proxy's password can show up without the name in front of it.
        const colon = value.indexOf(":");
        return proxies.has(r.name) && colon >= 0 ? [value, value.slice(colon + 1)] : [value];
      });
    } catch (e) {
      rethrowSafe(e);
    }
  }

  const levelsOf = (p: { id: string; groupId: string }) =>
    repos.secrets.listByScopes([
      { scope: "profile", scopeId: p.id },
      { scope: "group", scopeId: p.groupId },
      { scope: "global", scopeId: "" },
    ]);
  /** What a profile's output is masked with: its levels' values, and Baton's own. */
  const rowsForProfile = async (p: { id: string; groupId: string }) => [...(await levelsOf(p)), ...(await repos.secrets.listSystem())];

  async function cachedMasker(key: string, rows: () => Promise<SecretRecord[]>): Promise<CachedMasker> {
    const cached = maskers.get(key);
    if (cached) return cached;
    const before = changes;
    const values = await decryptAll(await rows());
    const made = { values: new Set(values), mask: secretMasker(values) };
    if (changes === before) maskers.set(key, made);
    return made;
  }

  /** The cached masker, or one that also knows `extra` values it doesn't have (changed or deleted meanwhile). */
  const withExtra = ({ values, mask }: CachedMasker, extra: readonly string[]): Masker =>
    extra.every((v) => values.has(v)) ? mask : secretMasker([...values, ...extra]);

  async function resolveScope(filter?: SecretsScopeFilter): Promise<ResolvedScope> {
    if (filter?.group !== undefined && filter?.profile !== undefined) {
      throw new ApiError("invalid", "give either group or profile, not both");
    }
    if (filter?.profile !== undefined) {
      const p = await repos.profiles.byName(filter.profile);
      if (!p) throw new ApiError("not_found", `no profile named ${filter.profile}`);
      return { scope: "profile", scopeId: p.id, scopeName: p.name, groupId: p.groupId, groupName: p.groupName };
    }
    if (filter?.group !== undefined) {
      const g = await repos.groups.byName(filter.group);
      if (!g) throw new ApiError("not_found", `no group named ${filter.group}`);
      return { scope: "group", scopeId: g.id, scopeName: g.name };
    }
    return { scope: "global", scopeId: "", scopeName: null };
  }

  function eventData(target: ResolvedScope): Record<string, unknown> {
    return target.scopeName !== null ? { scope: target.scope, [target.scope]: target.scopeName } : { scope: target.scope };
  }

  return {
    /** Settings changed which secrets are proxy passwords, so what's masked changed too. */
    forgetMaskers,

    /** The key for sealing a run's input; made if there's none yet, as for the first secret. */
    async keyForWrite(): Promise<Buffer> {
      try {
        const existingKeyId = await repos.secrets.anyKeyId();
        const loaded = await keyManager.getOrCreateForWrite(existingKeyId !== null);
        if (existingKeyId !== null) keyManager.assertMatches(loaded, existingKeyId);
        return loaded.key;
      } catch (e) {
        rethrowSafe(e);
      }
    },

    /** The key for opening a run's sealed input. Never makes one. */
    async keyForRead(): Promise<Buffer> {
      try {
        return (await keyManager.getForRead()).key;
      } catch (e) {
        rethrowSafe(e);
      }
    },

    /** Lists secrets visible in a scope (own and inherited, with where each comes from). Never returns values. */
    async list(filter?: SecretsScopeFilter): Promise<SecretSummary[]> {
      const target = await resolveScope(filter);
      const scopes: ScopeTarget[] = [{ scope: "global", scopeId: "" }];
      const names = new Map<string, string | null>([["global:", null]]);

      if (target.scope === "group") {
        scopes.push({ scope: "group", scopeId: target.scopeId });
        names.set(`group:${target.scopeId}`, target.scopeName);
      } else if (target.scope === "profile") {
        if (target.groupId !== undefined) {
          scopes.push({ scope: "group", scopeId: target.groupId });
          names.set(`group:${target.groupId}`, target.groupName ?? null);
        }
        scopes.push({ scope: "profile", scopeId: target.scopeId });
        names.set(`profile:${target.scopeId}`, target.scopeName);
      }

      const rows = await repos.secrets.listByScopes(scopes);
      return mergeScopedSecrets(target.scope, rows).map((r) => toSummary(r, names.get(`${r.scope}:${r.scopeId}`) ?? null, r.inherited));
    },

    /**
     * Creates or updates a secret. When `value` is omitted, updates only the `sites` of an existing secret
     * in that exact scope.
     */
    async set(input: SecretSetInput): Promise<SecretSetResult> {
      const target = await resolveScope(input);
      let normalizedSites: string[] | undefined;
      let warnings: string[] = [];
      if (input.sites !== undefined) {
        try {
          const parsed = normalizeSites(input.sites);
          normalizedSites = parsed.sites;
          warnings = parsed.warnings;
        } catch (e) {
          rethrowSafe(e);
        }
      }

      if (input.value !== undefined && input.value.length < MIN_MASKABLE_SECRET_LENGTH) {
        warnings.push(
          `Values shorter than ${MIN_MASKABLE_SECRET_LENGTH} characters cannot be masked safely, so fillSecret will refuse this secret (scripts can still use it with ctx.secret).`,
        );
      }

      const existing = await repos.secrets.find(target.scope, target.scopeId, input.name);
      const now = iso(clock.now());

      if (input.value === undefined) {
        if (!existing) {
          throw new ApiError("not_found", `no secret named ${input.name} in this scope`);
        }
        if (normalizedSites === undefined) {
          throw new ApiError("invalid", "provide a value or sites to update");
        }
        await audit.change(async (tx, record) => {
          await tx.secrets.updateSites(existing.id, normalizedSites, now);
          await record({ action: "secret.set", target: input.name, data: { ...eventData(target), sites: normalizedSites } });
        });
        forgetMaskers();
        const updated = await repos.secrets.find(target.scope, target.scopeId, input.name);
        if (!updated) throw new ApiError("not_found", `no secret named ${input.name} in this scope`);
        await events.emit("secret.set", input.name, eventData(target));
        return { secret: toSummary(updated, target.scopeName, false), warnings };
      }

      try {
        const existingKeyId = await repos.secrets.anyKeyId();
        const loaded = await keyManager.getOrCreateForWrite(existingKeyId !== null);
        if (existingKeyId !== null) keyManager.assertMatches(loaded, existingKeyId);
        const encrypted = encryptSecret(input.value, loaded.key, {
          scope: target.scope,
          scopeId: target.scopeId,
          name: input.name,
        });

        const { value } = input;
        const write = async (repos: Repos) => {
          if (existing) {
            await repos.secrets.updateEncrypted(existing.id, {
              nonce: encrypted.nonce,
              ciphertext: encrypted.ciphertext,
              tag: encrypted.tag,
              keyId: loaded.keyId,
              ...(normalizedSites !== undefined ? { sites: normalizedSites } : {}),
              updatedAt: now,
            });
          } else {
            await repos.secrets.insert({
              id: newId(),
              name: input.name,
              scope: target.scope,
              scopeId: target.scopeId,
              nonce: encrypted.nonce,
              ciphertext: encrypted.ciphertext,
              tag: encrypted.tag,
              keyId: loaded.keyId,
              sites: normalizedSites ?? [],
              createdAt: now,
              updatedAt: now,
              lastUsedAt: null,
            });
          }
        };
        const entry: AuditEntry = {
          action: "secret.set",
          target: input.name,
          data: { ...eventData(target), value: existing ? "changed" : "new", sites: normalizedSites },
          // The masker of every stored value was built before this one was stored.
          extra: [value],
        };
        await audit.change(
          async (tx, record) => {
            await write(tx);
            await record(entry);
          },
          [entry],
        );
      } catch (e) {
        rethrowSafe(e);
      }
      forgetMaskers();

      const saved = await repos.secrets.find(target.scope, target.scopeId, input.name);
      if (!saved) throw new ApiError("internal", "secret was not saved");
      await events.emit("secret.set", input.name, eventData(target));
      return { secret: toSummary(saved, target.scopeName, false), warnings };
    },

    /** Deletes a secret from the exact scope given (never deletes an inherited secret). */
    async delete(name: string, filter?: SecretsScopeFilter): Promise<void> {
      const target = await resolveScope(filter);
      await audit.change(async (tx, record) => {
        const removed = await tx.secrets.delete(target.scope, target.scopeId, name);
        if (!removed) throw new ApiError("not_found", `no secret named ${name} in this scope`);
        await record({ action: "secret.delete", target: name, data: eventData(target) });
      });
      forgetMaskers();
      await events.emit("secret.deleted", name, eventData(target));
    },

    /** Deletes all secrets belonging to a deleted group or purged profile. */
    async deleteForScope(scope: "group" | "profile", scopeId: string): Promise<void> {
      await audit.change(async (tx, record) => {
        const gone = await tx.secrets.listByScopes([{ scope, scopeId }]);
        await tx.secrets.deleteByScope(scope, scopeId);
        await record(...gone.map((s) => ({ action: "secret.delete", target: s.name, data: { scope } })));
      });
      forgetMaskers();
    },

    /**
     * Server-only lookup: resolves a secret for `profile` (profile > group > global), decrypts its value,
     * and records `lastUsedAt`. Returns null when no secret of that name exists for the profile.
     */
    async resolve(name: string, profileName: string): Promise<ResolvedSecret | null> {
      const profile = await repos.profiles.byName(profileName);
      if (!profile) throw new ApiError("not_found", `no profile named ${profileName}`);

      const candidates = await repos.secrets.findCandidates(name, [
        { scope: "profile", scopeId: profile.id },
        { scope: "group", scopeId: profile.groupId },
        { scope: "global", scopeId: "" },
      ]);
      const winner = pickSecret(candidates);
      if (!winner) return null;

      let value: string;
      try {
        const loaded = await keyManager.getForRead();
        keyManager.assertMatches(loaded, winner.keyId);
        value = decryptSecret({ nonce: winner.nonce, ciphertext: winner.ciphertext, tag: winner.tag }, loaded.key, {
          scope: winner.scope,
          scopeId: winner.scopeId,
          name: winner.name,
        });
      } catch (e) {
        rethrowSafe(e);
      }

      await repos.secrets.touchLastUsed(winner.id, iso(clock.now()));
      const scopeName = winner.scope === "profile" ? profile.name : winner.scope === "group" ? profile.groupName : null;
      return { name: winner.name, value, sites: winner.sites, scope: apiScope(winner.scope), scopeName };
    },

    /**
     * Server-only: which secret `resolve` would give, and when it was last set, without reading its value or counting
     * as a use.
     */
    async identify(name: string, profileName: string): Promise<SecretIdentity | null> {
      const profile = await repos.profiles.byName(profileName);
      if (!profile) return null;
      const candidates = await repos.secrets.findCandidates(name, [
        { scope: "profile", scopeId: profile.id },
        { scope: "group", scopeId: profile.groupId },
        { scope: "global", scopeId: "" },
      ]);
      const winner = pickSecret(candidates);
      if (!winner) return null;
      const scopeName = winner.scope === "profile" ? profile.name : winner.scope === "group" ? profile.groupName : null;
      return { scope: apiScope(winner.scope), scopeName, updatedAt: winner.updatedAt };
    },

    /**
     * Server-only: decrypts every secret value that applies to `profileName` across profile, group, and global
     * scopes, including overridden ones, so output masking never misses an older or broader-scope value.
     */
    async allValuesForProfile(profileName: string): Promise<string[]> {
      const profile = await repos.profiles.byName(profileName);
      return profile ? decryptAll(await rowsForProfile(profile)) : [];
    },

    /** Whether a script or a holder of the profile's runs could reach any stored secret (Baton's own don't count). */
    async hasForProfile(profileName: string): Promise<boolean> {
      const profile = await repos.profiles.byName(profileName);
      return profile !== undefined && (await levelsOf(profile)).length > 0;
    },

    /**
     * Encrypts a secret of Baton's own, and returns what stores it, for the caller's transaction. Such a secret is
     * only reached by its owner's id: never by the API, a script, `fillSecret` or a proxy.
     */
    async sealSystem(owner: string, name: string, value: string): Promise<(tx: Repos) => Promise<void>> {
      try {
        const existingKeyId = await repos.secrets.anyKeyId();
        const loaded = await keyManager.getOrCreateForWrite(existingKeyId !== null);
        if (existingKeyId !== null) keyManager.assertMatches(loaded, existingKeyId);
        const sealed = encryptSecret(value, loaded.key, { scope: "system", scopeId: owner, name });
        const now = iso(clock.now());
        return async (tx) => {
          const existing = await tx.secrets.find("system", owner, name);
          if (existing) await tx.secrets.updateEncrypted(existing.id, { ...sealed, keyId: loaded.keyId, updatedAt: now });
          else
            await tx.secrets.insert({
              ...sealed,
              id: newId(),
              name,
              scope: "system",
              scopeId: owner,
              keyId: loaded.keyId,
              sites: [],
              createdAt: now,
              updatedAt: now,
              lastUsedAt: null,
            });
        };
      } catch (e) {
        rethrowSafe(e);
      }
    },

    /** The value of one of Baton's own secrets, or null. */
    async openSystem(owner: string, name: string): Promise<string | null> {
      const row = await repos.secrets.find("system", owner, name);
      if (!row) return null;
      try {
        const loaded = await keyManager.getForRead();
        keyManager.assertMatches(loaded, row.keyId);
        return decryptSecret(row, loaded.key, { scope: "system", scopeId: owner, name });
      } catch (e) {
        rethrowSafe(e);
      }
    },

    /**
     * Masks every value of the profile's levels, and `extra` ones. Throws when the values can't be read.
     * A profile that doesn't exist (purged) has only the global ones.
     */
    async maskerForProfile(profileName: string, extra: readonly string[] = []): Promise<Masker> {
      const profile = await repos.profiles.byName(profileName);
      const scope = profile ?? { id: "", groupId: "" };
      // With the group in the key, a profile that moved can't get its old one.
      return withExtra(await cachedMasker(`profile:${scope.id}:${scope.groupId}`, () => rowsForProfile(scope)), extra);
    },

    /** Masks every value in the store. Throws when the values can't be read. */
    async maskerForAll(): Promise<Masker> {
      return (await cachedMasker("all", () => repos.secrets.listAll())).mask;
    },

    /**
     * The same, for the audit log, which asks at every change. Cached apart, so that writing an entry doesn't decide
     * when `maskerForAll` next reads the store.
     */
    async maskerForAudit(): Promise<(extra?: readonly string[]) => Masker> {
      const cached = await cachedMasker("audit", () => repos.secrets.listAll());
      // Not async: the log asks for a masker inside its transaction.
      return (extra = []) => withExtra(cached, extra);
    },

    /** Whether the store has any secret at all. */
    async hasAny(): Promise<boolean> {
      return (await repos.secrets.anyKeyId()) !== null;
    },

    /** Names and sites of secrets that can be filled via `fillSecret` for `profileName` (non-empty `sites`). */
    async fillableForProfile(profileName: string): Promise<Array<{ name: string; sites: string[] }>> {
      const profile = await repos.profiles.byName(profileName);
      if (!profile) return [];
      const scopes: ScopeTarget[] = [
        { scope: "global", scopeId: "" },
        { scope: "group", scopeId: profile.groupId },
        { scope: "profile", scopeId: profile.id },
      ];
      const rows = await repos.secrets.listByScopes(scopes);
      return mergeScopedSecrets("profile", rows)
        .filter((r) => r.sites.length > 0)
        .map((r) => ({ name: r.name, sites: r.sites }));
    },
  };
}

export type SecretsService = ReturnType<typeof secretsService>;
