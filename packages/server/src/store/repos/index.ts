import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { auditRepo } from "./audit.ts";
import { automationsRepo } from "./automations.ts";
import { browsersRepo } from "./browsers.ts";
import { channelsRepo } from "./channels.ts";
import { eventsRepo } from "./events.ts";
import { groupsRepo } from "./groups.ts";
import { hooksRepo } from "./hooks.ts";
import { linksRepo } from "./links.ts";
import { messagesRepo } from "./messages.ts";
import { profilesRepo } from "./profiles.ts";
import { runsRepo } from "./runs.ts";
import { secretsRepo } from "./secrets.ts";
import { settingsRepo } from "./settings.ts";
import { statsRepo } from "./stats.ts";
import { tokensRepo } from "./tokens.ts";
import { trashRepo } from "./trash.ts";
import { usersRepo } from "./users.ts";

export type { AutomationRecord } from "./automations.ts";
export type { BrowserRecord } from "./browsers.ts";
export type { ChannelRecord } from "./channels.ts";
export type { GroupRecord } from "./groups.ts";
export type { HookRecord } from "./hooks.ts";
export type { LinkRecord, LinkSessionRecord } from "./links.ts";
export type { MessageRecord } from "./messages.ts";
export type { ProfileRecord } from "./profiles.ts";
export type { RunFilter, RunHooks, RunRecord, StoredController, StoredControlRequest } from "./runs.ts";
export type { ScopeTarget, SecretRecord } from "./secrets.ts";
export type { TokenKind, TokenRecord } from "./tokens.ts";
export type { TrashRecord } from "./trash.ts";
export type { UserRecord } from "./users.ts";

export function createRepos(db: Kysely<DB>) {
  return {
    settings: settingsRepo(db),
    groups: groupsRepo(db),
    profiles: profilesRepo(db),
    browsers: browsersRepo(db),
    tokens: tokensRepo(db),
    users: usersRepo(db),
    events: eventsRepo(db),
    trash: trashRepo(db),
    automations: automationsRepo(db),
    runs: runsRepo(db),
    stats: statsRepo(db),
    hooks: hooksRepo(db),
    secrets: secretsRepo(db),
    audit: auditRepo(db),
    links: linksRepo(db),
    channels: channelsRepo(db),
    messages: messagesRepo(db),
  };
}
export type Repos = ReturnType<typeof createRepos>;
