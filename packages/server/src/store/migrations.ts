import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { sql } from "kysely";
import type { Migration, MigrationProvider } from "kysely/migration";

/**
 * Schema changes, in order. Never edit a migration that has shipped: add a new one. The test in store.test.ts
 * checks that the result matches TABLES.
 */
const MIGRATIONS: Record<string, Migration> = {
  "0001_initial": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("global_settings")
        .addColumn("id", "integer", (c) => c.primaryKey().notNull().check(sql`id = 1`))
        .addColumn("settings", "text", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("admin")
        .addColumn("id", "integer", (c) => c.primaryKey().notNull().check(sql`id = 1`))
        .addColumn("password_hash", "text", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("groups")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull().unique())
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("settings", "text", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("profiles")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull().unique())
        .addColumn("group_id", "text", (c) => c.notNull().references("groups.id"))
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("settings", "text", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("browsers")
        .addColumn("profile_id", "text", (c) => c.primaryKey().notNull().references("profiles.id"))
        .addColumn("state", "text", (c) => c.notNull())
        .addColumn("pid", "integer")
        .addColumn("port", "integer")
        .addColumn("display", "integer")
        .addColumn("opened_at", "text", (c) => c.notNull())
        .addColumn("over_limit", "integer", (c) => c.notNull())
        .addColumn("holders", "text", (c) => c.notNull())
        .addColumn("idle_since", "text")
        .addColumn("lease_until", "text", (c) => c.notNull())
        .addColumn("missed_pings", "integer", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("tokens")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull())
        .addColumn("hash", "text", (c) => c.notNull().unique())
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("last_used_at", "text")
        .execute();
      await db.schema
        .createTable("events")
        .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement().notNull())
        .addColumn("at", "text", (c) => c.notNull())
        .addColumn("type", "text", (c) => c.notNull())
        .addColumn("subject", "text")
        .addColumn("data", "text", (c) => c.notNull())
        .execute();
      await db.schema.createIndex("events_at").on("events").column("at").execute();
      await db.schema
        .createTable("trash")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("profile_id", "text", (c) => c.notNull())
        .addColumn("profile_name", "text", (c) => c.notNull())
        .addColumn("group_name", "text", (c) => c.notNull())
        .addColumn("settings", "text", (c) => c.notNull())
        .addColumn("path", "text", (c) => c.notNull())
        .addColumn("deleted_at", "text", (c) => c.notNull())
        .addColumn("purge_after", "text", (c) => c.notNull())
        .execute();
    },
  },
  "0002_runs": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("automations")
        .addColumn("name", "text", (c) => c.primaryKey().notNull())
        .addColumn("path", "text", (c) => c.notNull())
        .addColumn("added_at", "text", (c) => c.notNull())
        .addColumn("loaded_at", "text", (c) => c.notNull())
        .addColumn("info", "text")
        .addColumn("error", "text")
        .execute();
      await db.schema
        .createTable("runs")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("automation", "text", (c) => c.notNull())
        .addColumn("automation_path", "text", (c) => c.notNull())
        .addColumn("profile_id", "text", (c) => c.notNull())
        .addColumn("profile", "text", (c) => c.notNull())
        .addColumn("status", "text", (c) => c.notNull())
        .addColumn("input", "text", (c) => c.notNull())
        .addColumn("state", "text")
        .addColumn("position", "text")
        .addColumn("current_step", "text")
        .addColumn("item_index", "integer")
        .addColumn("items_total", "integer")
        .addColumn("reason", "text")
        .addColumn("error", "text")
        .addColumn("result", "text")
        .addColumn("target_id", "text")
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("started_at", "text")
        .addColumn("ended_at", "text")
        .execute();
      await db.schema.createIndex("runs_status").on("runs").column("status").execute();
      await db.schema.createIndex("runs_created_at").on("runs").column("created_at").execute();
    },
  },
  "0003_takeover": {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable("runs").addColumn("controller", "text").execute();
      await db.schema.alterTable("runs").addColumn("waiting_since", "text").execute();
      await db.schema.alterTable("runs").addColumn("control_request", "text").execute();
    },
  },
  "0004_hooks": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("hooks")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("spec", "text", (c) => c.notNull())
        .addColumn("created_at", "text", (c) => c.notNull())
        .execute();
      await db.schema.alterTable("runs").addColumn("hooks", "text").execute();
    },
  },
  "0005_scheduler": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable("runs")
        .addColumn("priority", "integer", (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema.alterTable("runs").addColumn("not_before", "text").execute();
      await db.schema
        .alterTable("runs")
        .addColumn("sites", "text", (c) => c.notNull().defaultTo("[]"))
        .execute();
    },
  },
  "0006_pace": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable("runs")
        .addColumn("pace", "text", (c) => c.notNull().defaultTo("normal"))
        .execute();
    },
  },
  "0007_handover_at_end": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable("runs")
        .addColumn("handover_at_end", "integer", (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema
        .alterTable("runs")
        .addColumn("at_end", "integer", (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  "0008_request_key": {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable("runs").addColumn("request_key", "text").execute();
      await db.schema.createIndex("runs_request_key").on("runs").column("request_key").unique().execute();
    },
  },
  "0009_run_stats": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("run_stats")
        .addColumn("run_id", "text", (c) => c.primaryKey().notNull().references("runs.id").onDelete("cascade"))
        .addColumn("steps_finished", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("steps_retried", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("page_commands", "text", (c) => c.notNull().defaultTo("{}"))
        .addColumn("page_text_chars", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("last_seen_at", "text", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("run_spans")
        .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement().notNull())
        .addColumn("run_id", "text", (c) => c.notNull().references("runs.id").onDelete("cascade"))
        .addColumn("kind", "text", (c) => c.notNull())
        .addColumn("started_at", "text", (c) => c.notNull())
        .addColumn("ended_at", "text")
        .addColumn("controller_name", "text")
        .addColumn("controller_via", "text")
        .addColumn("outcome", "text")
        .execute();
      await db.schema.createIndex("run_spans_run_id").on("run_spans").column("run_id").execute();
      await db.schema.createIndex("run_spans_open").on("run_spans").columns(["run_id", "ended_at"]).execute();
    },
  },
  "0010_token_scope": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable("tokens")
        .addColumn("scope", "text", (c) => c.notNull().defaultTo("full"))
        .execute();
    },
  },
  "0011_secrets": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("secrets")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull())
        .addColumn("scope", "text", (c) => c.notNull())
        .addColumn("scope_id", "text", (c) => c.notNull())
        .addColumn("nonce", "text", (c) => c.notNull())
        .addColumn("ciphertext", "text", (c) => c.notNull())
        .addColumn("tag", "text", (c) => c.notNull())
        .addColumn("key_id", "text", (c) => c.notNull())
        .addColumn("sites", "text", (c) => c.notNull())
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("updated_at", "text", (c) => c.notNull())
        .addColumn("last_used_at", "text")
        .execute();
      await db.schema.createIndex("secrets_scope_name").on("secrets").columns(["scope", "scope_id", "name"]).unique().execute();
      await db.schema.createIndex("secrets_scope_id").on("secrets").columns(["scope", "scope_id"]).execute();
    },
  },
  "0012_users": {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable("users")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull().unique().modifyEnd(sql`collate nocase`))
        .addColumn("password_hash", "text", (c) => c.notNull())
        .addColumn("role", "text", (c) => c.notNull())
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("disabled_at", "text")
        .execute();
      // The admin password becomes the user `admin`.
      await sql`insert into users (id, name, password_hash, role, created_at)
        select ${randomUUID()}, 'admin', password_hash, 'admin', ${new Date().toISOString()} from admin where id = 1`.execute(db);
      // A token without a user was made on the baton machine itself (through its socket, or before this version
      // when no password was set); it keeps working with the rights of its scope.
      await sql`alter table tokens add column user_id text references users(id) on delete cascade`.execute(db);
      await db.schema
        .alterTable("tokens")
        .addColumn("kind", "text", (c) => c.notNull().defaultTo("api"))
        .execute();
      await sql`update tokens set user_id = (select id from users where name = 'admin')`.execute(db);
      // The web UI's sign-ins are told apart by their names (see WEB_DEVICE_PREFIX).
      await sql`update tokens set kind = 'session' where substr(name, 1, 6) = 'web · '`.execute(db);
      await db.schema.dropTable("admin").execute();
    },
  },
  "0013_sessions": {
    async up(db: Kysely<unknown>) {
      // Sessions now end. Those there already count from now, so the upgrade signs nobody out.
      await db.schema.alterTable("tokens").addColumn("session_since", "text").execute();
      await sql`update tokens set session_since = ${new Date().toISOString()} where kind = 'session'`.execute(db);
    },
  },
  "0014_audit": {
    async up(db: Kysely<unknown>) {
      // Only added to (see audit/log.ts). `prev_hash` is unique, so no two entries can follow the same one.
      await db.schema
        .createTable("audit")
        .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement().notNull())
        .addColumn("at", "text", (c) => c.notNull())
        .addColumn("user", "text")
        .addColumn("via", "text", (c) => c.notNull())
        .addColumn("address", "text")
        .addColumn("action", "text", (c) => c.notNull())
        .addColumn("target", "text")
        .addColumn("data", "text", (c) => c.notNull())
        .addColumn("prev_hash", "text", (c) => c.notNull().unique())
        .addColumn("hash", "text", (c) => c.notNull())
        .execute();
      await db.schema.createIndex("audit_at").on("audit").column("at").execute();
      await db.schema.createIndex("audit_user").on("audit").column("user").execute();
      await db.schema.createIndex("audit_action").on("audit").column("action").execute();
      await db.schema.createIndex("audit_target").on("audit").column("target").execute();
    },
  },
  "0015_links": {
    async up(db: Kysely<unknown>) {
      // Takeover links. Only hashes of the link's secret and of its session are kept.
      await db.schema
        .createTable("links")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("run_id", "text", (c) => c.notNull().references("runs.id").onDelete("cascade"))
        .addColumn("secret_hash", "text", (c) => c.notNull().unique())
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("expires_at", "text", (c) => c.notNull())
        .addColumn("created_by", "text", (c) => c.notNull())
        .addColumn("creator_id", "text")
        .addColumn("used_at", "text")
        .addColumn("revoked_at", "text")
        .addColumn("session_hash", "text")
        .addColumn("session_until", "text")
        .addColumn("session_user_id", "text")
        .addColumn("session_user_stamp", "text")
        .addColumn("session_token_id", "text")
        .execute();
      await db.schema.createIndex("links_run_id").on("links").column("run_id").execute();
      await db.schema.createIndex("links_session_hash").on("links").column("session_hash").execute();
    },
  },
  "0016_channels": {
    async up(db: Kysely<unknown>) {
      // Where messages go. A webhook's address and a mail password are in `secrets` (scope `system`), not here.
      await db.schema
        .createTable("channels")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("name", "text", (c) => c.notNull().unique())
        .addColumn("kind", "text", (c) => c.notNull())
        .addColumn("config", "text", (c) => c.notNull())
        .addColumn("paused_at", "text")
        .addColumn("paused_why", "text")
        .addColumn("failures", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("last_sent_at", "text")
        .addColumn("last_error", "text")
        .addColumn("hold_until", "text")
        .addColumn("created_at", "text", (c) => c.notNull())
        .execute();
      // The queue, and what was sent lately (so the same isn't sent again). `reason` is masked and shortened.
      await db.schema
        .createTable("messages")
        .addColumn("id", "text", (c) => c.primaryKey().notNull())
        .addColumn("channel_id", "text", (c) => c.notNull().references("channels.id").onDelete("cascade"))
        .addColumn("run_id", "text", (c) => c.notNull())
        .addColumn("event", "text", (c) => c.notNull())
        .addColumn("reason_key", "text", (c) => c.notNull())
        .addColumn("automation", "text", (c) => c.notNull())
        .addColumn("profile", "text", (c) => c.notNull())
        .addColumn("reason", "text")
        .addColumn("created_at", "text", (c) => c.notNull())
        .addColumn("state", "text", (c) => c.notNull())
        .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("next_at", "text", (c) => c.notNull())
        .addColumn("link_id", "text")
        .execute();
      await db.schema.createIndex("messages_state").on("messages").columns(["state", "next_at"]).execute();
      await db.schema.createIndex("messages_run").on("messages").columns(["run_id", "channel_id"]).execute();
    },
  },
};

export const migrationProvider: MigrationProvider = { getMigrations: async () => MIGRATIONS };
