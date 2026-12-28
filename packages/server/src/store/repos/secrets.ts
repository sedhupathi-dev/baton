import { SecretScope } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import type { SecretScopeKind } from "../../secrets/crypto.ts";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

const SitesSchema = z.array(z.string());
const StoredScope = z.enum([...SecretScope.options, "system"]);

export type SecretRecord = {
  id: string;
  name: string;
  scope: SecretScopeKind;
  scopeId: string;
  nonce: string;
  ciphertext: string;
  tag: string;
  keyId: string;
  sites: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
};

export type ScopeTarget = { scope: SecretScopeKind; scopeId: string };

const toRecord = (r: Selectable<DB["secrets"]>): SecretRecord => ({
  id: r.id,
  name: r.name,
  scope: StoredScope.parse(r.scope),
  scopeId: r.scope_id,
  nonce: r.nonce,
  ciphertext: r.ciphertext,
  tag: r.tag,
  keyId: r.key_id,
  sites: readJson(SitesSchema, r.sites, `sites of secret ${r.name}`),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastUsedAt: r.last_used_at,
});

export function secretsRepo(db: Kysely<DB>) {
  return {
    async find(scope: SecretScopeKind, scopeId: string, name: string): Promise<SecretRecord | undefined> {
      const row = await db
        .selectFrom("secrets")
        .selectAll()
        .where("scope", "=", scope)
        .where("scope_id", "=", scopeId)
        .where("name", "=", name)
        .executeTakeFirst();
      return row && toRecord(row);
    },

    async findCandidates(name: string, scopes: readonly ScopeTarget[]): Promise<SecretRecord[]> {
      if (scopes.length === 0) return [];
      const rows = await db
        .selectFrom("secrets")
        .selectAll()
        .where("name", "=", name)
        .where((eb) => eb.or(scopes.map((s) => eb.and([eb("scope", "=", s.scope), eb("scope_id", "=", s.scopeId)]))))
        .execute();
      return rows.map(toRecord);
    },

    async listByScopes(scopes: readonly ScopeTarget[]): Promise<SecretRecord[]> {
      if (scopes.length === 0) return [];
      const rows = await db
        .selectFrom("secrets")
        .selectAll()
        .where((eb) => eb.or(scopes.map((s) => eb.and([eb("scope", "=", s.scope), eb("scope_id", "=", s.scopeId)]))))
        .orderBy("name")
        .execute();
      return rows.map(toRecord);
    },

    /** Baton's own secrets, of every owner: what a run's masking covers besides its profile's levels. */
    async listSystem(): Promise<SecretRecord[]> {
      return (await db.selectFrom("secrets").selectAll().where("scope", "=", "system").execute()).map(toRecord);
    },

    async listAll(): Promise<SecretRecord[]> {
      return (await db.selectFrom("secrets").selectAll().execute()).map(toRecord);
    },

    /** Returns the `key_id` of any stored secret, or null when no secrets exist yet. */
    async anyKeyId(): Promise<string | null> {
      const row = await db.selectFrom("secrets").select("key_id").limit(1).executeTakeFirst();
      return row ? row.key_id : null;
    },

    async insert(s: SecretRecord): Promise<void> {
      await db
        .insertInto("secrets")
        .values({
          id: s.id,
          name: s.name,
          scope: s.scope,
          scope_id: s.scopeId,
          nonce: s.nonce,
          ciphertext: s.ciphertext,
          tag: s.tag,
          key_id: s.keyId,
          sites: writeJson(s.sites),
          created_at: s.createdAt,
          updated_at: s.updatedAt,
          last_used_at: s.lastUsedAt,
        })
        .execute();
    },

    async updateEncrypted(
      id: string,
      change: { nonce: string; ciphertext: string; tag: string; keyId: string; sites?: string[]; updatedAt: string },
    ): Promise<void> {
      await db
        .updateTable("secrets")
        .set({
          nonce: change.nonce,
          ciphertext: change.ciphertext,
          tag: change.tag,
          key_id: change.keyId,
          ...(change.sites !== undefined ? { sites: writeJson(change.sites) } : {}),
          updated_at: change.updatedAt,
        })
        .where("id", "=", id)
        .execute();
    },

    async updateSites(id: string, sites: string[], updatedAt: string): Promise<void> {
      await db
        .updateTable("secrets")
        .set({ sites: writeJson(sites), updated_at: updatedAt })
        .where("id", "=", id)
        .execute();
    },

    async touchLastUsed(id: string, at: string): Promise<void> {
      await db.updateTable("secrets").set({ last_used_at: at }).where("id", "=", id).execute();
    },

    async delete(scope: SecretScopeKind, scopeId: string, name: string): Promise<boolean> {
      const res = await db
        .deleteFrom("secrets")
        .where("scope", "=", scope)
        .where("scope_id", "=", scopeId)
        .where("name", "=", name)
        .executeTakeFirst();
      return Number(res.numDeletedRows) > 0;
    },

    async deleteByScope(scope: SecretScopeKind, scopeId: string): Promise<number> {
      const res = await db.deleteFrom("secrets").where("scope", "=", scope).where("scope_id", "=", scopeId).executeTakeFirst();
      return Number(res.numDeletedRows);
    },
  };
}
