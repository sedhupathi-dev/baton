/**
 * Channels: listed, added, changed, tested and removed. A webhook's address and a mail password go into the vault
 * (scope `system`) and come out only to send.
 */
import {
  ApiError,
  type ChannelAdd,
  type ChannelChange,
  type ChannelSummary,
  type ChannelTestResult,
  DEFAULT_CHANNEL_EVENTS,
  type EmailInput,
} from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import { type Clock, iso } from "../clock.ts";
import type { LicenceService } from "../licence/service.ts";
import type { KeyedLock } from "../lock.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { ChannelRecord, Repos } from "../store/repos/index.ts";
import { webhookParts, webhookUrl } from "./address.ts";
import { dropPending } from "./drop.ts";
import type { Destination, Send } from "./send.ts";
import { SendError } from "./send-error.ts";
import { testMessage } from "./text.ts";

export const LICENCE_NEEDED = "messages to Slack, Teams and email need a team licence";

export const WEBHOOK_SECRET = "channel:webhook";
export const PASSWORD_SECRET = "channel:password";

export type ChannelsDeps = {
  repos: Pick<Repos, "channels" | "messages" | "groups" | "profiles">;
  secrets: Pick<SecretsService, "sealSystem" | "openSystem" | "forgetMaskers">;
  licence: Pick<LicenceService, "has">;
  audit: Pick<AuditLog, "change">;
  clock: Clock;
  newId: () => string;
  send: Send;
  /** By channel id, shared with the queue: a channel's settings and secret change together, and are read together. */
  turn: KeyedLock;
  /** Ends a test that's under way when the server stops. */
  stopping?: AbortSignal;
};

type Sealed = Awaited<ReturnType<SecretsService["sealSystem"]>>;

/** Where a channel's messages go, with what it takes to get in; its secrets are read here and nowhere else. */
export async function destinationOf(channel: ChannelRecord, secrets: Pick<SecretsService, "openSystem">): Promise<Destination> {
  const missing = () => new SendError("the channel's stored secret is missing: set it again");
  if (channel.kind !== "email") {
    const webhook = await secrets.openSystem(channel.id, WEBHOOK_SECRET);
    if (webhook === null) throw missing();
    return { kind: channel.kind, webhook };
  }
  const email = channel.config.email;
  if (!email) throw missing();
  const { hasPassword, ...rest } = email;
  const password = hasPassword ? await secrets.openSystem(channel.id, PASSWORD_SECRET) : null;
  if (hasPassword && password === null) throw missing();
  return { kind: "email", ...rest, password };
}

export function channelsService({ repos, secrets, licence, audit, clock, newId, send, turn, stopping }: ChannelsDeps) {
  function needsLicence(): void {
    if (!licence.has("team")) throw new ApiError("forbidden", LICENCE_NEEDED);
  }

  async function summaries(records: ChannelRecord[]): Promise<ChannelSummary[]> {
    const groups = new Map((await repos.groups.list()).map((g) => [g.id, g.name]));
    const profiles = new Map((await repos.profiles.list()).map((p) => [p.id, p.name]));
    const names = (ids: string[], of: Map<string, string>) => ids.flatMap((id) => of.get(id) ?? []).sort();
    return records.map(({ id, name, kind, config, paused, failures, lastSentAt, lastError, createdAt }) => ({
      id,
      name,
      kind,
      events: config.events,
      groups: names(config.groups, groups),
      profiles: names(config.profiles, profiles),
      takeoverLink: config.takeoverLink,
      limited: config.groups.length > 0 || config.profiles.length > 0,
      webhookHost: config.webhookHost,
      email: config.email,
      paused,
      failures,
      lastSentAt,
      lastError,
      createdAt,
    }));
  }
  const summary = async (name: string) => (await summaries([await require(name)]))[0] as ChannelSummary;

  async function require(name: string): Promise<ChannelRecord> {
    const found = await repos.channels.byName(name);
    if (!found) throw new ApiError("not_found", `no channel named ${name}`);
    return found;
  }

  async function ids(what: "group" | "profile", names: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const name of new Set(names)) {
      const found = await (what === "group" ? repos.groups : repos.profiles).byName(name);
      if (!found) throw new ApiError("not_found", `no ${what} named ${name}`);
      out.push(found.id);
    }
    return out;
  }

  /** The stored form of mail settings, and the password to store. `before`: the settings being replaced. */
  function mail(input: EmailInput, before: ChannelRecord["config"]["email"]) {
    const port = input.port ?? (input.security === "tls" ? 465 : 587);
    const user = input.user ?? null;
    let hasPassword = input.password !== undefined;
    // A stored password is only ever sent where it was given for.
    const same =
      before?.hasPassword === true &&
      before.host === input.host &&
      before.port === port &&
      before.security === input.security &&
      before.user === user;
    if (!hasPassword && user !== null) {
      if (!same) throw new ApiError("invalid", "give the mail password (again, when the server, port, security or user changes)");
      hasPassword = true;
    }
    if (hasPassword && user === null) throw new ApiError("invalid", "a mail password needs a user name");
    const email = { host: input.host, port, security: input.security, user, from: input.from, to: input.to, hasPassword };
    return { email, password: input.password };
  }

  return {
    async list(): Promise<ChannelSummary[]> {
      return summaries(await repos.channels.list());
    },

    async add(input: ChannelAdd): Promise<ChannelSummary> {
      needsLicence();
      const { name, kind } = input;
      const id = newId();
      let webhookHost: string | null = null;
      let email: ChannelRecord["config"]["email"] = null;
      let sealed: Sealed | null = null;
      let values: string[] = [];
      if (kind === "email") {
        if (!input.email || input.webhook !== undefined) throw new ApiError("invalid", "an email channel takes mail settings");
        const made = mail(input.email, null);
        email = made.email;
        if (made.password !== undefined) {
          sealed = await secrets.sealSystem(id, PASSWORD_SECRET, made.password);
          values = [made.password];
        }
      } else {
        if (input.webhook === undefined || input.email !== undefined)
          throw new ApiError("invalid", `a ${kind} channel takes a webhook address`);
        webhookHost = webhookUrl(kind, input.webhook).hostname;
        sealed = await secrets.sealSystem(id, WEBHOOK_SECRET, input.webhook);
        values = webhookParts(input.webhook);
      }
      const record: ChannelRecord = {
        id,
        name,
        kind,
        config: {
          events: [...new Set(input.events ?? DEFAULT_CHANNEL_EVENTS)],
          groups: await ids("group", input.groups ?? []),
          profiles: await ids("profile", input.profiles ?? []),
          takeoverLink: input.takeoverLink ?? false,
          webhookHost,
          email,
        },
        paused: null,
        failures: 0,
        lastSentAt: null,
        lastError: null,
        holdUntil: null,
        createdAt: iso(clock.now()),
      };
      await audit.change(
        async (tx, add) => {
          if (await tx.channels.byName(name)) throw new ApiError("conflict", `there is already a channel named ${name}`);
          await tx.channels.add(record);
          await sealed?.(tx);
          const { events, takeoverLink } = record.config;
          const data = { kind, events, groups: input.groups ?? [], profiles: input.profiles ?? [], takeoverLink };
          await add({ action: "channel.add", target: name, data, extra: values });
        },
        [{ action: "channel.add", extra: values }],
      );
      secrets.forgetMaskers();
      return summary(name);
    },

    async change(name: string, input: ChannelChange): Promise<ChannelSummary> {
      // Stopping messages always works.
      if (!(input.paused === true && Object.keys(input).length === 1)) needsLicence();
      const before = await require(name);
      /** Only what was sent: laid over what's stored when it's written, not over what was read before. */
      const config: Partial<ChannelRecord["config"]> = {};
      const changed: string[] = [];
      let sealed: Sealed | null = null;
      let dropPassword = false;
      let values: string[] = [];
      if (input.webhook !== undefined) {
        if (before.kind === "email") throw new ApiError("invalid", "an email channel has no webhook address");
        config.webhookHost = webhookUrl(before.kind, input.webhook).hostname;
        sealed = await secrets.sealSystem(before.id, WEBHOOK_SECRET, input.webhook);
        values = webhookParts(input.webhook);
        changed.push("webhook");
      }
      if (input.email !== undefined) {
        if (before.kind !== "email") throw new ApiError("invalid", `a ${before.kind} channel has no mail settings`);
        const made = mail(input.email, before.config.email);
        config.email = made.email;
        dropPassword = !made.email.hasPassword;
        if (made.password !== undefined) {
          sealed = await secrets.sealSystem(before.id, PASSWORD_SECRET, made.password);
          values = [made.password];
        }
        changed.push("email");
      }
      if (input.events !== undefined) config.events = [...new Set(input.events)];
      if (input.groups !== undefined) config.groups = await ids("group", input.groups);
      if (input.profiles !== undefined) config.profiles = await ids("profile", input.profiles);
      if (input.takeoverLink !== undefined) config.takeoverLink = input.takeoverLink;
      for (const key of ["events", "groups", "profiles", "takeoverLink"] as const) if (input[key] !== undefined) changed.push(key);

      await turn(before.id, () =>
        audit.change(
          async (tx, add) => {
            const current = await tx.channels.byId(before.id);
            if (!current) throw new ApiError("not_found", `no channel named ${name}`);
            if (changed.length > 0) {
              // A stored password was judged against these settings: they must still be the ones.
              if (input.email !== undefined && JSON.stringify(current.config.email) !== JSON.stringify(before.config.email))
                throw new ApiError("conflict", `channel ${name} was changed meanwhile: try again`);
              await tx.channels.setConfig(before.id, { ...current.config, ...config });
              await sealed?.(tx);
              if (dropPassword) await tx.secrets.delete("system", before.id, PASSWORD_SECRET);
              // A new destination starts with a clean record, and what was meant for the old one doesn't go to it.
              if (input.webhook !== undefined || input.email !== undefined) {
                await tx.channels.resetFailures(before.id);
                await dropPending(tx, add, before.id, iso(clock.now()));
              }
              const data = {
                changed,
                events: input.events,
                groups: input.groups,
                profiles: input.profiles,
                takeoverLink: input.takeoverLink,
              };
              await add({ action: "channel.change", target: name, data, extra: values });
            }
            if (input.paused === true && !current.paused) {
              await tx.channels.pause(before.id, { at: iso(clock.now()), why: "user" });
              await dropPending(tx, add, before.id, iso(clock.now()));
              await add({ action: "channel.pause", target: name });
            } else if (input.paused === false && current.paused) {
              await tx.channels.pause(before.id, null);
              await tx.channels.resetFailures(before.id);
              await add({ action: "channel.resume", target: name });
            }
          },
          [{ action: "channel.change", extra: values }],
        ),
      );
      secrets.forgetMaskers();
      return summary(name);
    },

    async remove(name: string): Promise<void> {
      const { id } = await require(name);
      await turn(id, () =>
        audit.change(async (tx, add) => {
          const found = await tx.channels.byId(id);
          if (!found) throw new ApiError("not_found", `no channel named ${name}`);
          await dropPending(tx, add, id, iso(clock.now()));
          await tx.channels.delete(id);
          await tx.secrets.deleteByScope("system", id);
          await add({ action: "channel.remove", target: name, data: { kind: found.kind } });
        }),
      );
      secrets.forgetMaskers();
    },

    /** Sends a test message now, and says whether it arrived. Works on a paused channel, and doesn't resume it. */
    async test(name: string): Promise<ChannelTestResult> {
      needsLicence();
      const channel = await require(name);
      await audit.change(async (_tx, add) => add({ action: "channel.test", target: name, data: { kind: channel.kind } }));
      try {
        // Read again, in turn with changes: never the old settings with a new secret.
        const to = await turn(channel.id, async () => destinationOf(await require(name), secrets));
        await send(to, testMessage(name), stopping ?? new AbortController().signal);
      } catch (e) {
        return { ok: false, error: e instanceof SendError || e instanceof ApiError ? e.message : "couldn't send the message" };
      }
      return { ok: true, error: null };
    },
  };
}
export type ChannelsService = ReturnType<typeof channelsService>;
