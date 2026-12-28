/**
 * Sends the messages: a run's events become rows in the queue, and each row is tried a few times. Nothing waits for
 * a delivery: not the run, not a request, and closing the server only cuts it off. A takeover link is made here, per
 * message, and its address is kept in memory alone.
 */
import { createHash } from "node:crypto";
import type { ChannelEvent, Event } from "@baton/shared";
import { asActor, SYSTEM } from "../audit/actor.ts";
import type { AuditLog } from "../audit/log.ts";
import type { Clock } from "../clock.ts";
import type { EventBus } from "../events/bus.ts";
import type { LicenceService } from "../licence/service.ts";
import type { LinksService } from "../links/service.ts";
import { type KeyedLock, keyedLock } from "../lock.ts";
import type { Masker } from "../secrets/mask.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { ChannelRecord, MessageRecord, Repos, RunRecord } from "../store/repos/index.ts";
import { dropPending, revokeUnused } from "./drop.ts";
import { EVENT_OF, follows } from "./rules.ts";
import type { Destination, Send } from "./send.ts";
import { SendError } from "./send-error.ts";
import { destinationOf } from "./service.ts";
import { type Message, shortReason, titleOf } from "./text.ts";

/** The same message about the same run isn't queued again within this. */
export const REPEAT_MS = 5 * 60_000;
/** The waits before the second and the third try. */
export const RETRY_MS: readonly number[] = [15_000, 60_000];
/** A channel pauses after this many failed tries in a row. */
export const FAILURES_TO_PAUSE = 10;
/** The longest a service can ask to be left alone. */
export const RETRY_AFTER_MAX_MS = 5 * 60_000;
/** A message this old (the server was down, say) isn't news any more. */
export const STALE_MS = 60 * 60_000;
/** Finished messages are kept this long. */
const KEPT_MS = 24 * 60 * 60_000;

export type QueueDeps = {
  repos: Pick<Repos, "channels" | "links" | "messages" | "profiles" | "runs">;
  secrets: Pick<SecretsService, "openSystem" | "maskerForAll">;
  licence: Pick<LicenceService, "has">;
  events: Pick<EventBus, "subscribe">;
  audit: Pick<AuditLog, "change">;
  links: Pick<LinksService, "create">;
  clock: Clock;
  newId: () => string;
  send: Send;
  /** By channel id, shared with the channels service. */
  turn: KeyedLock;
  /** The start of the web UI's address, from `publicUrl`; without one, messages carry no address. */
  publicUrl: string | undefined;
  /** Aborted when the server stops; cuts off what's being sent. */
  stopping: AbortController;
  onError: (context: string, error: unknown) => void;
  retryMs?: readonly number[];
};

export function messageQueue({
  repos,
  secrets,
  licence,
  events,
  audit,
  links,
  clock,
  newId,
  send,
  turn: channelTurn,
  publicUrl,
  stopping,
  onError,
  retryMs = RETRY_MS,
}: QueueDeps) {
  const tries = retryMs.length + 1;
  const pending = new Set<Promise<void>>();
  /** Channels with a message on its way: one at a time each, so a slow one holds up only itself. */
  const busy = new Set<string>();
  /** The address of each takeover link made for a message that may be tried again. */
  const addresses = new Map<string, string>();
  const turn = keyedLock();
  let timer: NodeJS.Timeout | undefined;
  let started = false;

  const at = (ms = 0) => new Date(clock.now().getTime() + ms).toISOString();

  function track(work: Promise<void>, context: string): void {
    const done = work.catch((e: unknown) => onError(context, e)).finally(() => pending.delete(done));
    pending.add(done);
  }

  async function reasonOf(reason: unknown): Promise<string | null> {
    if (typeof reason !== "string") return null;
    let mask: Masker;
    try {
      mask = await secrets.maskerForAll();
    } catch (e) {
      // What can't be masked doesn't leave.
      onError("masking a message", e);
      return null;
    }
    return shortReason(reason, mask);
  }

  /** A run that can be told about, with its profile as it is now. */
  async function aboutRun(runId: string): Promise<{ run: RunRecord; profile: { id: string; groupId: string } | null } | null> {
    const run = await repos.runs.get(runId);
    // A run that asks for no global hooks (a manual one, say) is nobody's to hear about.
    if (!run || run.hooks?.noDefaults) return null;
    return { run, profile: (await repos.profiles.byId(run.profileId)) ?? null };
  }

  async function enqueue(event: Event, kind: ChannelEvent, runId: string): Promise<void> {
    if (!licence.has("team")) return;
    const channels = await repos.channels.list();
    if (channels.length === 0) return;
    const about = await aboutRun(runId);
    if (!about) return;
    const { run, profile } = about;
    const reason = kind === "done" ? null : await reasonOf(event.data.reason);
    const reasonKey = createHash("sha256")
      .update(reason ?? "")
      .digest("hex");
    for (const channel of channels) {
      if (!follows(channel, kind, profile)) continue;
      const same = { channelId: channel.id, runId, event: kind, reasonKey };
      if (await repos.messages.recent(same, at(-REPEAT_MS))) continue;
      await repos.messages.add({
        ...same,
        id: newId(),
        automation: run.automation,
        profile: run.profile,
        reason,
        createdAt: at(),
        state: "pending",
        attempts: 0,
        nextAt: at(),
        linkId: null,
      });
    }
    pump();
  }

  /**
   * Takes back the link of a message that goes on, or ends, without it: revoked, taken off the message in the same
   * change, and its address forgotten. So a revoked link still on a message was revoked by someone else.
   */
  async function takeBack(m: MessageRecord): Promise<void> {
    const { id, linkId } = m;
    addresses.delete(id);
    if (linkId === null) return;
    await asActor(SYSTEM, () =>
      audit.change(async (tx, record) => {
        await revokeUnused(tx, record, linkId, at());
        await tx.messages.update(id, { linkId: null });
      }),
    );
    m.linkId = null;
  }

  /** The address the message carries: a takeover link where the channel asks for one, else the run's. */
  async function linkOf(channel: ChannelRecord, m: MessageRecord): Promise<Message["link"]> {
    const run = publicUrl === undefined ? null : { label: "Open the run", url: `${publicUrl}/runs/${encodeURIComponent(m.runId)}` };
    // Without `publicUrl` a link would carry the listening address, which no reader of the channel can be given.
    if (!channel.config.takeoverLink || m.event !== "needs_takeover" || publicUrl === undefined) {
      await takeBack(m);
      return run;
    }
    const link = m.linkId === null ? undefined : await repos.links.byId(m.linkId);
    // Revoked by hand: whoever did that wants no link out there, so none is made in its place.
    if (link && link.revokedAt !== null) {
      addresses.delete(m.id);
      return run;
    }
    let url = link && link.usedAt === null && link.expiresAt > at() ? addresses.get(m.id) : undefined;
    if (url === undefined) {
      try {
        // Ended, used, or from before a restart (its address is gone): this message gets another.
        await takeBack(m);
        const made = await asActor(SYSTEM, () => links.create(m.runId, { userId: null, name: `channel ${channel.name}` }));
        url = made.url;
        addresses.set(m.id, url);
        await repos.messages.update(m.id, { linkId: made.id });
      } catch (e) {
        // The run went on, say. The message still goes, without a link that hands it over.
        onError("making a takeover link for a message", e);
        return run;
      }
    }
    return { label: "Take over (works once, for whoever opens it first)", url };
  }

  async function finish(m: MessageRecord, state: "sent" | "failed"): Promise<void> {
    if (state === "failed") await takeBack(m);
    addresses.delete(m.id);
    await repos.messages.update(m.id, { state });
  }

  async function failed(channel: ChannelRecord, m: MessageRecord, attempts: number, error: unknown): Promise<void> {
    if (!(error instanceof SendError)) onError("sending a message", error);
    const why = error instanceof SendError ? error.message : "couldn't send the message";
    const asked = error instanceof SendError ? Math.min(error.retryAfterMs ?? 0, RETRY_AFTER_MAX_MS) : 0;
    // The whole channel waits, not only this message: the next one would only fail the same way.
    const wait = Math.max(retryMs[attempts - 1] ?? retryMs.at(-1) ?? 0, asked);
    const failures = await repos.channels.failed(channel.id, why, at(wait));
    if (attempts >= tries) await finish(m, "failed");
    else await repos.messages.update(m.id, { nextAt: at(wait) });
    if (failures < FAILURES_TO_PAUSE) return;
    await asActor(SYSTEM, () =>
      audit.change(async (tx, record) => {
        const current = await tx.channels.byId(channel.id);
        if (!current || current.paused) return;
        await tx.channels.pause(channel.id, { at: at(), why: "failures" });
        await dropPending(tx, record, channel.id, at());
        await record({ action: "channel.pause", target: channel.name, data: { why: "failures" } });
      }),
    );
  }

  type Ready = { channel: ChannelRecord; attempts: number; to: Destination; message: Message };

  /**
   * What to send for a waiting message, going by the channel, the run and the profile as they are now; null if it
   * isn't to be sent. In turn with changes to the channel, so what was meant for one destination never gets another's.
   */
  async function prepare(id: string): Promise<Ready | null> {
    const m = await repos.messages.byId(id);
    if (m?.state !== "pending") {
      addresses.delete(id);
      return null;
    }
    const channel = await repos.channels.byId(m.channelId);
    const about = await aboutRun(m.runId);
    const tooOld = clock.now().getTime() - Date.parse(m.createdAt) > STALE_MS;
    if (!channel || !about || !follows(channel, m.event, about.profile) || tooOld || m.attempts >= tries || !licence.has("team")) {
      await finish(m, "failed");
      return null;
    }
    const attempts = m.attempts + 1;
    // Counted before it's sent: a server that dies while sending doesn't try for ever.
    await repos.messages.update(m.id, { attempts });
    try {
      const to = await destinationOf(channel, secrets);
      const link = await linkOf(channel, m);
      const message = { title: titleOf(m.automation, m.event), profile: m.profile, reason: await reasonOf(m.reason), link };
      return { channel, attempts, to, message };
    } catch (e) {
      const current = await repos.messages.byId(m.id);
      if (current) await failed(channel, current, attempts, e);
      return null;
    }
  }

  async function deliver({ id, channelId, attempts: before }: MessageRecord): Promise<void> {
    const ready = await channelTurn(channelId, () => prepare(id));
    if (!ready) return;
    let problem: { error: unknown } | null = null;
    try {
      stopping.signal.throwIfAborted();
      await send(ready.to, ready.message, stopping.signal);
    } catch (e) {
      // Cut off by the server stopping: not the channel's failure, and it gets this try again.
      if (stopping.signal.aborted) return repos.messages.update(id, { attempts: before });
      problem = { error: e };
    }
    await channelTurn(channelId, async () => {
      // Dropped meanwhile (paused, removed, sent elsewhere now): how it went says nothing about the channel as it is.
      const m = await repos.messages.byId(id);
      if (!m) {
        addresses.delete(id);
        return;
      }
      if (problem) return failed(ready.channel, m, ready.attempts, problem.error);
      await finish(m, "sent");
      await repos.channels.sent(channelId, at());
    });
  }

  /** Starts what's due, and sets the timer for what comes next. */
  async function next(): Promise<void> {
    if (stopping.signal.aborted) return;
    clearTimeout(timer);
    const now = at();
    const later: string[] = [];
    // A time further ahead than any wait was written before the clock was set back: it doesn't count.
    const latest = at(RETRY_AFTER_MAX_MS);
    const held = new Map((await repos.channels.list()).map((c) => [c.id, c.holdUntil ?? ""]));
    const waiting = await repos.messages.pending();
    // A change to a channel drops what waited for it: no address is kept for a message that's gone.
    for (const id of addresses.keys()) if (!waiting.some((m) => m.id === id)) addresses.delete(id);
    for (const m of waiting) {
      if (busy.has(m.channelId)) continue;
      const hold = held.get(m.channelId) ?? "";
      const due = [hold, m.nextAt].map((time) => (time > latest ? now : time)).sort()[1] as string;
      if (due > now) {
        later.push(due);
        continue;
      }
      busy.add(m.channelId);
      const done = deliver(m).then(
        () => {
          busy.delete(m.channelId);
          pump();
        },
        (e: unknown) => {
          // The database, say. Not tried again at once: that could go round without end.
          busy.delete(m.channelId);
          timer = setTimeout(pump, retryMs[0] ?? REPEAT_MS);
          timer.unref();
          throw e;
        },
      );
      track(done, "sending a message");
    }
    const soonest = later.sort()[0];
    if (soonest !== undefined && !stopping.signal.aborted) {
      // Capped, whatever the times say: Node takes a delay of over 24 days as none at all.
      const delay = Math.min(Math.max(0, Date.parse(soonest) - clock.now().getTime()), RETRY_AFTER_MAX_MS);
      timer = setTimeout(pump, delay);
      timer.unref();
    }
  }

  function pump(): void {
    if (!started || stopping.signal.aborted) return;
    track(turn("pump", next), "looking for messages to send");
  }

  const unsubscribe = events.subscribe((event) => {
    const kind = EVENT_OF[event.type];
    const runId = event.subject;
    if (kind === undefined || runId === null || stopping.signal.aborted) return;
    // In turn, so that two events at once can't both find nothing recent.
    track(
      turn("enqueue", () => enqueue(event, kind, runId)),
      "queueing a message",
    );
  });

  return {
    /** How many takeover links' addresses are held in memory; for tests. */
    remembered: (): number => addresses.size,
    /** Sends what was waiting before this start, and what comes. */
    start(): void {
      started = true;
      pump();
    },
    /** Removes finished messages that are no longer needed. */
    purge: () => repos.messages.purge(at(-KEPT_MS)),
    /** Stops queueing and sending; resolves once nothing of it touches the database any more. */
    async stop(): Promise<void> {
      unsubscribe();
      stopping.abort();
      clearTimeout(timer);
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}
export type MessageQueue = ReturnType<typeof messageQueue>;
