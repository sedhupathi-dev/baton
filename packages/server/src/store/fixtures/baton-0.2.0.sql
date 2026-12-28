-- A baton 0.2.0 database at 0007_handover_at_end, with rows in every table. Made from the code at tag v0.2.0:
-- its store/ folder (git archive v0.2.0 packages/server/src/store) created a new database with openStore, one or
-- two neutral rows went into every table, and this is the dump of sqlite_master and the rows. Don't regenerate
-- it from newer code: it stands for the databases that are already out there.
CREATE TABLE "kysely_migration" ("name" varchar(255) not null primary key, "timestamp" varchar(255) not null);
CREATE TABLE "kysely_migration_lock" ("id" varchar(255) not null primary key, "is_locked" integer default 0 not null);
CREATE TABLE "global_settings" ("id" integer not null primary key check (id = 1), "settings" text not null);
CREATE TABLE "admin" ("id" integer not null primary key check (id = 1), "password_hash" text not null);
CREATE TABLE "groups" ("id" text not null primary key, "name" text not null unique, "created_at" text not null, "settings" text not null);
CREATE TABLE "profiles" ("id" text not null primary key, "name" text not null unique, "group_id" text not null references "groups" ("id"), "created_at" text not null, "settings" text not null);
CREATE TABLE "browsers" ("profile_id" text not null primary key references "profiles" ("id"), "state" text not null, "pid" integer, "port" integer, "display" integer, "opened_at" text not null, "over_limit" integer not null, "holders" text not null, "idle_since" text, "lease_until" text not null, "missed_pings" integer not null);
CREATE TABLE "tokens" ("id" text not null primary key, "name" text not null, "hash" text not null unique, "created_at" text not null, "last_used_at" text);
CREATE TABLE "events" ("id" integer not null primary key autoincrement, "at" text not null, "type" text not null, "subject" text, "data" text not null);
CREATE INDEX "events_at" on "events" ("at");
CREATE TABLE "trash" ("id" text not null primary key, "profile_id" text not null, "profile_name" text not null, "group_name" text not null, "settings" text not null, "path" text not null, "deleted_at" text not null, "purge_after" text not null);
CREATE TABLE "automations" ("name" text not null primary key, "path" text not null, "added_at" text not null, "loaded_at" text not null, "info" text, "error" text);
CREATE TABLE "runs" ("id" text not null primary key, "automation" text not null, "automation_path" text not null, "profile_id" text not null, "profile" text not null, "status" text not null, "input" text not null, "state" text, "position" text, "current_step" text, "item_index" integer, "items_total" integer, "reason" text, "error" text, "result" text, "target_id" text, "created_at" text not null, "started_at" text, "ended_at" text, "controller" text, "waiting_since" text, "control_request" text, "hooks" text, "priority" integer default 0 not null, "not_before" text, "sites" text default '[]' not null, "pace" text default 'normal' not null, "handover_at_end" integer default 0 not null, "at_end" integer default 0 not null);
CREATE INDEX "runs_status" on "runs" ("status");
CREATE INDEX "runs_created_at" on "runs" ("created_at");
CREATE TABLE "hooks" ("id" text not null primary key, "spec" text not null, "created_at" text not null);
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0001_initial', '2026-12-25T05:56:58.476Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0002_runs', '2026-12-25T05:56:58.490Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0003_takeover', '2026-12-25T05:56:58.502Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0004_hooks', '2026-12-25T05:56:58.517Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0005_scheduler', '2026-12-25T05:56:58.532Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0006_pace', '2026-12-25T05:56:58.539Z');
INSERT INTO "kysely_migration" ("name", "timestamp") VALUES ('0007_handover_at_end', '2026-12-25T05:56:58.546Z');
INSERT INTO "kysely_migration_lock" ("id", "is_locked") VALUES ('migration_lock', 0);
INSERT INTO "global_settings" ("id", "settings") VALUES (1, '{"maxBrowsers":3}');
INSERT INTO "admin" ("id", "password_hash") VALUES (1, 'not-a-real-hash');
INSERT INTO "groups" ("id", "name", "created_at", "settings") VALUES ('g1', 'team', '2026-11-22T10:00:00.000Z', '{}');
INSERT INTO "profiles" ("id", "name", "group_id", "created_at", "settings") VALUES ('p1', 'acct-a', 'g1', '2026-11-22T10:00:00.000Z', '{}');
INSERT INTO "profiles" ("id", "name", "group_id", "created_at", "settings") VALUES ('p2', 'acct-b', 'g1', '2026-11-22T10:00:00.000Z', '{}');
INSERT INTO "browsers" ("profile_id", "state", "pid", "port", "display", "opened_at", "over_limit", "holders", "idle_since", "lease_until", "missed_pings") VALUES ('p1', 'open', 4000000, 41000, 99, '2026-11-22T10:00:00.000Z', 0, '[]', NULL, '2026-11-22T10:00:00.000Z', 0);
INSERT INTO "tokens" ("id", "name", "hash", "created_at", "last_used_at") VALUES ('t1', 'ci', 'not-a-real-hash', '2026-11-22T10:00:00.000Z', NULL);
INSERT INTO "events" ("id", "at", "type", "subject", "data") VALUES (1, '2026-11-22T10:00:00.000Z', 'browser.opened', 'acct-a', '{"note":"it''s open,\nsecond line"}');
INSERT INTO "trash" ("id", "profile_id", "profile_name", "group_name", "settings", "path", "deleted_at", "purge_after") VALUES ('x1', 'p0', 'acct-old', 'team', '{}', '/srv/baton/trash/x1', '2026-11-22T10:00:00.000Z', '2026-11-22T10:00:00.000Z');
INSERT INTO "automations" ("name", "path", "added_at", "loaded_at", "info", "error") VALUES ('upload-listing', '/srv/automations/upload-listing.ts', '2026-11-22T10:00:00.000Z', '2026-11-22T10:00:00.000Z', NULL, NULL);
INSERT INTO "runs" ("id", "automation", "automation_path", "profile_id", "profile", "status", "input", "state", "position", "current_step", "item_index", "items_total", "reason", "error", "result", "target_id", "created_at", "started_at", "ended_at", "controller", "waiting_since", "control_request", "hooks", "priority", "not_before", "sites", "pace", "handover_at_end", "at_end") VALUES ('r1', 'upload-listing', '/srv/automations/upload-listing.ts', 'p1', 'acct-a', 'done', '{"url":"https://app.example.com","title":"Lamp – ünïcode"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-11-22T10:00:00.000Z', NULL, '2026-11-22T10:00:00.000Z', NULL, NULL, NULL, NULL, 2, NULL, '[]', 'normal', 1, 0);
INSERT INTO "hooks" ("id", "spec", "created_at") VALUES ('h1', '{"on":["run.needs_takeover"],"webhook":"https://app.example.com/hook"}', '2026-11-22T10:00:00.000Z');
