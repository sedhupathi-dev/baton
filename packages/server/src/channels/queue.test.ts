import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogService } from "../catalog.ts";
import { homePaths } from "../config/home.ts";
import { eventBus } from "../events/bus.ts";
import { keyedLock } from "../lock.ts";
import { createKeyManager } from "../secrets/key.ts";
import { secretsService } from "../secrets/service.ts";
import { openStore, type Store } from "../store/db.ts";
import { createRepos, type Repos, type RunRecord } from "../store/repos/index.ts";
import { testAudit } from "../testing/audit.ts";
import { FAILURES_TO_PAUSE, messageQueue, REPEAT_MS, RETRY_AFTER_MAX_MS, STALE_MS } from "./queue.ts";
import type { Destination } from "./send.ts";
import { SendError } from "./send-error.ts";
import { channelsService } from "./service.ts";
import type { Message } from "./text.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
const PUBLIC = "https://baton.example.com";

let dir: string;
let store: Store;
let repos: Repos;
/** How far the clock is ahead of the real one. */
let ahead: number;
let licensed: boolean;
let sent: { to: Destination; message: Message }[];
/** What a send does; by default it arrives. */
let answer: (to: Destination, signal: AbortSignal) => Promise<void>;
let links: { runId: string; name: string }[];
let errors: string[];
const stops: (() => Promise<void>)[] = [];
const clock = { now: () => new Date(Date.now() + ahead) };

/** A server's worth of channels and queue on the same database; a second one is the server after a restart. */
async function setup(
  options: { publicUrl?: string | undefined; retryMs?: number[]; start?: boolean; beforeSecret?: () => Promise<void> } = {},
) {
  const events = eventBus(repos, clock);
  const paths = homePaths(dir);
  const audit = testAudit(store.db, clock);
  const keyManager = createKeyManager({ keyFile: paths.secretKey, envKey: undefined });
  let n = 0;
  const prefix = Math.random().toString(36).slice(2);
  const newId = () => `${prefix}${++n}`;
  const secrets = secretsService({ repos, keyManager, events, clock, newId, audit });
  const browsers = { list: async () => [], isOpen: async () => false };
  const catalog = catalogService({ repos, browsers, events, clock, paths, newId, secrets, audit, licence: { has: () => false } });
  const licence = { has: () => licensed };
  const stopping = new AbortController();
  const send = async (to: Destination, message: Message, signal: AbortSignal) => {
    sent.push({ to, message });
    await answer(to, signal);
  };
  const turn = keyedLock();
  const channels = channelsService({ repos, secrets, licence, audit, clock, newId, send, turn, stopping: stopping.signal });
  const queue = messageQueue({
    turn,
    repos,
    secrets: {
      maskerForAll: () => secrets.maskerForAll(),
      openSystem: async (channelId, name) => {
        await options.beforeSecret?.();
        return secrets.openSystem(channelId, name);
      },
    },
    licence,
    events,
    audit,
    clock,
    newId,
    send,
    links: {
      create: async (runId, maker) => {
        links.push({ runId, name: maker.name });
        const id = `link${links.length}`;
        const times = { createdAt: clock.now().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" };
        await repos.links.create({ id, runId, secretHash: id, createdBy: maker.name, creatorId: null, ...times });
        return { id, url: `${PUBLIC}/link#secret-of-${id}`, expiresAt: "x" };
      },
    },
    publicUrl: "publicUrl" in options ? options.publicUrl : PUBLIC,
    stopping,
    onError: (context, e) => errors.push(`${context}: ${(e as Error).message}`),
    retryMs: options.retryMs ?? [5, 10],
  });
  stops.push(() => queue.stop());
  if (options.start !== false) queue.start();
  const emit = (type: "run.needs_takeover" | "run.failed" | "run.done" | "run.parked", reason?: string, runId = "r_1") =>
    events.emit(type, runId, { profile: "acct-a", automation: "upload-listing", ...(reason ? { reason } : {}) });
  return { events, secrets, catalog, channels, queue, emit };
}

function run(id: string, over: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    automation: "upload-listing",
    automationPath: "/x/upload-listing.ts",
    profileId: "p1",
    profile: "acct-a",
    status: "needs_takeover",
    input: { secretInput: "input words" },
    state: { kept: "state words" },
    position: null,
    currentStep: null,
    itemIndex: null,
    itemsTotal: null,
    reason: null,
    error: null,
    result: null,
    targetId: null,
    createdAt: "2026-11-22T10:00:00.000Z",
    startedAt: null,
    endedAt: null,
    controller: null,
    waitingSince: null,
    controlRequest: null,
    hooks: null,
    priority: 0,
    notBefore: null,
    sites: [],
    pace: "normal",
    handoverAtEnd: false,
    atEnd: false,
    requestKey: null,
    ...over,
  };
}

const rows = () => store.db.selectFrom("messages").selectAll().execute();
const states = async () => (await rows()).map((r) => r.state);
const channel = async (name = "alerts") =>
  (await repos.channels.byName(name)) as NonNullable<Awaited<ReturnType<typeof repos.channels.byName>>>;
const hang = (_to: Destination, signal: AbortSignal) =>
  new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new SendError("cut off"))));
const settle = () => new Promise((r) => setTimeout(r, 60));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-queue-"));
  store = await openStore(":memory:");
  repos = createRepos(store.db);
  ahead = 0;
  licensed = true;
  sent = [];
  links = [];
  errors = [];
  answer = async () => {};
  await repos.runs.put(run("r_1"));
  await repos.runs.put(run("r_2"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stops.splice(0).map((stop) => stop()));
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("the message queue", () => {
  it.each([
    ["run.needs_takeover", "upload-listing needs a takeover"],
    ["run.failed", "upload-listing failed"],
    ["run.parked", "upload-listing was parked"],
  ] as const)("sends %s with the profile, the masked reason and the run's address", async (type, title) => {
    const { channels, secrets, emit } = await setup();
    await secrets.set({ name: "pw", value: "hunter2-hunter2" });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await emit(type, "refused hunter2-hunter2");
    await expect.poll(states).toEqual(["sent"]);
    expect(sent[0]?.message).toEqual({
      title,
      profile: "acct-a",
      reason: "refused [secret]",
      link: { label: "Open the run", url: `${PUBLIC}/runs/r_1` },
    });
    const dump = JSON.stringify([sent, await rows()]);
    for (const never of ["input words", "state words", "hunter2"]) expect(dump.replaceAll(SLACK, "")).not.toContain(never);
    expect((await channel()).lastSentAt).not.toBeNull();
  });

  it("sends done only where it's followed, without a reason, and no address without publicUrl", async () => {
    const { channels, emit } = await setup({ publicUrl: undefined });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await emit("run.done", "words");
    await settle();
    expect(sent).toEqual([]);
    await channels.change("alerts", { events: ["done"] });
    await emit("run.done", "words");
    await expect.poll(states).toEqual(["sent"]);
    expect(sent[0]?.message).toMatchObject({ reason: null, link: null });
  });

  it("says nothing about a run without global hooks, or without a licence", async () => {
    const { channels, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await repos.runs.put(run("r_3", { hooks: { list: [], noDefaults: true } }));
    await emit("run.failed", "x", "r_3");
    licensed = false;
    await emit("run.failed", "x");
    await settle();
    expect(await rows()).toEqual([]);
  });

  it("doesn't send what waits once the licence has ended", async () => {
    const { channels, emit } = await setup({ retryMs: [30, 30] });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = async () => {
      licensed = false;
      throw new SendError("Slack answered 500");
    };
    await emit("run.failed", "x");
    await expect.poll(states).toEqual(["failed"]);
    expect(sent).toHaveLength(1);
  });

  it("sends one message per run and reason in five minutes", async () => {
    const { channels, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await Promise.all([emit("run.needs_takeover", "otp"), emit("run.needs_takeover", "otp"), emit("run.needs_takeover", "otp")]);
    await emit("run.needs_takeover", "captcha");
    await emit("run.needs_takeover", "otp", "r_2");
    await expect.poll(() => sent.length).toBe(3);
    await settle();
    expect(sent).toHaveLength(3);
    ahead = REPEAT_MS + 1000;
    await emit("run.needs_takeover", "otp");
    await expect.poll(() => sent.length).toBe(4);
  });

  it("tries three times with a growing wait, then gives up", async () => {
    const times: number[] = [];
    const { channels, emit } = await setup({ retryMs: [40, 120] });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = async () => {
      times.push(Date.now());
      throw new SendError("Slack answered 500");
    };
    await emit("run.failed", "x");
    await expect.poll(states).toEqual(["failed"]);
    await settle();
    expect(times).toHaveLength(3);
    const [first, second, third] = times as [number, number, number];
    expect(second - first).toBeGreaterThanOrEqual(35);
    expect(third - second).toBeGreaterThanOrEqual(110);
    expect(await channel()).toMatchObject({ failures: 3, lastError: "Slack answered 500", paused: null });
  });

  it(`pauses a channel after ${FAILURES_TO_PAUSE} failures in a row, and resumes it clean`, async () => {
    const { channels, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = async () => {
      throw new SendError("Slack answered 404");
    };
    for (let i = 0; i < 4; i++) await emit("run.failed", `reason ${i}`);
    await expect.poll(async () => (await channel()).paused?.why).toBe("failures");
    await settle();
    expect(sent).toHaveLength(FAILURES_TO_PAUSE);
    expect(await states()).not.toContain("pending");
    const audit = await repos.audit.page({}, { limit: 20 });
    expect(audit.find((e) => e.action === "channel.pause")).toMatchObject({ via: "system", target: "alerts" });
    // Paused: nothing is queued.
    await emit("run.failed", "while paused");
    await settle();
    expect(sent).toHaveLength(FAILURES_TO_PAUSE);
    answer = async () => {};
    expect(await channels.change("alerts", { paused: false })).toMatchObject({ paused: null, failures: 0, lastError: null });
    await emit("run.failed", "after");
    await expect.poll(async () => (await channel()).lastSentAt).not.toBeNull();
  });

  it("a success ends the run of failures", async () => {
    const { channels, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    let left = 2;
    answer = async () => {
      if (left-- > 0) throw new SendError("Slack answered 500");
    };
    await emit("run.failed", "x");
    await expect.poll(states).toEqual(["sent"]);
    expect(await channel()).toMatchObject({ failures: 0, lastError: null });
  });

  it("a channel that hangs holds up neither the others, nor the event, nor closing", async () => {
    const { channels, queue, emit } = await setup();
    await channels.add({ name: "slow", kind: "slack", webhook: SLACK });
    await channels.add({ name: "fine", kind: "slack", webhook: `${SLACK}y` });
    answer = (to, signal) => (to.kind === "slack" && to.webhook === SLACK ? hang(to, signal) : Promise.resolve());
    await emit("run.failed", "one");
    await emit("run.failed", "two");
    await expect.poll(() => sent.filter((s) => s.to.kind === "slack" && s.to.webhook !== SLACK).length).toBe(2);
    const started = Date.now();
    await queue.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    // What was cut off keeps its tries, and isn't the channel's failure.
    const waiting = (await rows()).filter((r) => r.state === "pending");
    expect(waiting.map((r) => r.attempts)).toEqual([0, 0]);
    expect(await channel("slow")).toMatchObject({ failures: 0 });
  });

  it("sends what was waiting after a restart, and drops what's too old", async () => {
    const first = await setup();
    await first.channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = hang;
    await first.emit("run.failed", "x");
    await expect.poll(() => sent.length).toBe(1);
    await first.queue.stop();
    sent = [];
    answer = async () => {};
    const second = await setup();
    await expect.poll(states).toEqual(["sent"]);
    await second.queue.stop();

    answer = hang;
    const third = await setup();
    await third.emit("run.failed", "y", "r_2");
    await expect.poll(() => sent.length).toBe(2);
    await third.queue.stop();
    ahead = STALE_MS + 1000;
    sent = [];
    answer = async () => {};
    await setup();
    await expect.poll(async () => (await states()).filter((s) => s === "pending")).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("doesn't try for ever a message that was being sent when the server died", async () => {
    const { channels, emit } = await setup({ start: false });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await emit("run.failed", "x");
    await expect.poll(states).toEqual(["pending"]);
    await store.db.updateTable("messages").set({ attempts: 3 }).execute();
    await setup();
    await expect.poll(states).toEqual(["failed"]);
    expect(sent).toEqual([]);
  });

  it("makes a takeover link per message, for that message only, and tries again with the same", async () => {
    const { channels, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK, takeoverLink: true, events: ["needs_takeover", "failed"] });
    let left = 1;
    answer = async () => {
      if (left-- > 0) throw new SendError("Slack answered 500");
    };
    await emit("run.needs_takeover", "otp");
    await expect.poll(states).toEqual(["sent"]);
    expect(links).toEqual([{ runId: "r_1", name: "channel alerts" }]);
    expect(sent.map((s) => s.message.link?.url)).toEqual([`${PUBLIC}/link#secret-of-link1`, `${PUBLIC}/link#secret-of-link1`]);
    expect((await rows())[0]?.link_id).toBe("link1");
    expect(JSON.stringify([await rows(), await repos.audit.page({}, { limit: 20 }), errors])).not.toContain("secret-of-");
    await emit("run.needs_takeover", "captcha");
    await expect.poll(() => links.length).toBe(2);
    // Only a run that waits can be taken over.
    await emit("run.failed", "broken");
    await expect.poll(() => sent.at(-1)?.message.link?.url).toBe(`${PUBLIC}/runs/r_1`);
    expect(links).toHaveLength(2);
  });

  it("leaves the reason out while stored values can't be read", async () => {
    const { channels, secrets, emit } = await setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await secrets.set({ name: "pw", value: "hunter2-hunter2" });
    await store.db.updateTable("secrets").set({ key_id: "0000000000000000" }).where("scope", "=", "global").execute();
    secrets.forgetMaskers();
    await emit("run.failed", "refused hunter2-hunter2");
    await expect.poll(states).toEqual(["sent"]);
    expect(sent[0]?.message.reason).toBeNull();
    expect(JSON.stringify(await rows())).not.toContain("hunter2");
  });

  const WAIT = 60_000;
  /** Past the wait after a failed try; an event no channel follows makes the queue look. */
  async function retryNow(s: Awaited<ReturnType<typeof setup>>) {
    ahead += WAIT + 1000;
    await s.emit("run.parked", "look", "r_2");
  }

  const revoked = async (id: string) => (await repos.links.byId(id))?.revokedAt !== null;

  /** A channel for group `team`, a run of `acct-a` in it, and a first try that fails: the message waits. */
  async function waiting(more: object = {}) {
    const first = await setup({ retryMs: [WAIT, WAIT] });
    await first.catalog.createGroup("team");
    await first.catalog.createGroup("other");
    await first.catalog.createProfile("acct-a", "team");
    const profile = (await repos.profiles.byName("acct-a")) as { id: string };
    await repos.runs.put(run("r_1", { profileId: profile.id }));
    const events = ["needs_takeover"] as const;
    await first.channels.add({ name: "alerts", kind: "slack", webhook: SLACK, events: [...events], takeoverLink: true, ...more });
    answer = async () => {
      throw new SendError("Slack answered 500");
    };
    await first.emit("run.needs_takeover", "otp");
    await expect.poll(async () => (await channel()).failures).toBe(1);
    expect(sent).toHaveLength(1);
    answer = async () => {};
    return first;
  }

  const CHANGES: [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][] = [
    ["limited to another group", (s) => s.channels.change("alerts", { groups: ["other"] })],
    ["limited to other events", (s) => s.channels.change("alerts", { events: ["done"] })],
    ["no longer for the profile, moved to another group", (s) => s.catalog.patchProfile("acct-a", { group: "other" })],
  ];

  it.each(CHANGES)("doesn't send what waits for a channel %s, and takes the link back", async (_what, change) => {
    const first = await waiting({ groups: ["team"] });
    await change(first);
    await retryNow(first);
    await expect.poll(states).toEqual(["failed"]);
    expect(sent).toHaveLength(1);
    expect(links).toHaveLength(1);
    expect(await revoked("link1")).toBe(true);
    const audit = await repos.audit.page({}, { limit: 20 });
    expect(audit.find((e) => e.action === "link.revoke")).toMatchObject({ via: "system", target: "link1" });
  });

  it.each(CHANGES)("nor after a restart, when the channel is %s", async (_what, change) => {
    const first = await waiting({ groups: ["team"] });
    await first.queue.stop();
    await change(first);
    ahead += WAIT + 1000;
    await setup();
    await expect.poll(states).toEqual(["failed"]);
    expect(sent).toHaveLength(1);
    expect(links).toHaveLength(1);
    expect(await revoked("link1")).toBe(true);
  });

  it.each([
    ["sent to another address", (s: Awaited<ReturnType<typeof setup>>) => s.channels.change("alerts", { webhook: `${SLACK}z` })],
    ["paused", (s: Awaited<ReturnType<typeof setup>>) => s.channels.change("alerts", { paused: true })],
    ["removed", (s: Awaited<ReturnType<typeof setup>>) => s.channels.remove("alerts")],
  ])("drops what waits for a channel that is %s, in that change, and takes the link back", async (_what, change) => {
    const first = await waiting();
    await change(first);
    expect(await rows()).toEqual([]);
    expect(await revoked("link1")).toBe(true);
    await settle();
    expect(sent).toHaveLength(1);
  });

  it("drops what waits when the mail settings change", async () => {
    const { channels, emit } = await setup({ retryMs: [150, 150] });
    const email = { host: "mail.example.com", security: "tls" as const, from: "baton@example.com", to: ["team@example.com"] };
    await channels.add({ name: "alerts", kind: "email", email });
    answer = async () => {
      throw new SendError("couldn't reach the mail server");
    };
    await emit("run.failed", "x");
    await expect.poll(() => sent.length).toBe(1);
    await channels.change("alerts", { email: { ...email, to: ["other@example.com"] } });
    expect(await rows()).toEqual([]);
  });

  it("keeps a link that was used, and gives a message from before a restart a new one", async () => {
    const first = await waiting();
    await first.queue.stop();
    answer = async () => {
      throw new SendError("Slack answered 500");
    };
    ahead += WAIT + 1000;
    const second = await setup({ retryMs: [WAIT, WAIT] });
    await expect.poll(async () => (await channel()).failures).toBe(2);
    expect(links).toHaveLength(2);
    expect(await revoked("link1")).toBe(true);
    const session = { hash: "h", until: "2099-01-01T00:00:00.000Z", userId: null, userStamp: null, tokenId: null };
    await repos.links.use("link2", clock.now().toISOString(), session);
    const channels = await repos.channels.list();
    await repos.channels.pause(channels[0]?.id as string, { at: clock.now().toISOString(), why: "user" });
    await retryNow(second);
    // The channel is paused, so the event doesn't make the queue look: resuming another does.
    await second.channels.add({ name: "other", kind: "slack", webhook: `${SLACK}o`, events: ["done"] });
    await second.emit("run.parked", "look again", "r_2");
    await expect.poll(states).toEqual(["failed"]);
    expect(await revoked("link2")).toBe(false);
  });

  it("makes no takeover link without publicUrl", async () => {
    const { channels, emit } = await setup({ publicUrl: undefined });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK, takeoverLink: true });
    await emit("run.needs_takeover", "otp");
    await expect.poll(states).toEqual(["sent"]);
    expect(links).toEqual([]);
    expect(sent[0]?.message.link).toBeNull();
  });

  it("holds a channel back after a failed try, so a short outage neither pauses it nor drops anything", async () => {
    const { channels, emit } = await setup({ retryMs: [600, 600] });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await channels.add({ name: "fine", kind: "slack", webhook: `${SLACK}y` });
    let down = true;
    answer = async (to) => {
      if (to.kind === "slack" && to.webhook === SLACK && down) throw new SendError("Slack answered 429");
    };
    for (let i = 0; i < 12; i++) await emit("run.failed", `reason ${i}`);
    // The other channel gets all of them while this one waits.
    const to = (webhook: string) => sent.filter((s) => s.to.kind === "slack" && s.to.webhook === webhook);
    await expect.poll(() => to(`${SLACK}y`).length).toBe(12);
    await expect.poll(async () => (await channel()).failures).toBe(1);
    expect(to(SLACK)).toHaveLength(1);
    down = false;
    await expect.poll(async () => (await states()).filter((s) => s === "sent").length, { timeout: 5000 }).toBe(24);
    expect(await channel()).toMatchObject({ paused: null, failures: 0 });
    expect(to(SLACK)).toHaveLength(13);
  });

  it("waits as long as the service asks, up to a limit, also after a restart", async () => {
    const first = await setup();
    await first.channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = async () => {
      throw new SendError("Slack answered 429", 24 * 60 * 60_000);
    };
    await first.emit("run.failed", "x");
    await expect.poll(async () => (await channel()).failures).toBe(1);
    await first.queue.stop();
    const hold = Date.parse((await channel()).holdUntil as string) - clock.now().getTime();
    expect(hold).toBeGreaterThan(RETRY_AFTER_MAX_MS - 5000);
    expect(hold).toBeLessThanOrEqual(RETRY_AFTER_MAX_MS);
    sent = [];
    answer = async () => {};
    const second = await setup();
    await second.emit("run.failed", "y", "r_2");
    await settle();
    expect(sent).toEqual([]);
    ahead = RETRY_AFTER_MAX_MS;
    await second.emit("run.failed", "z", "r_2");
    await expect.poll(states).toEqual(["sent", "sent", "sent"]);
  });

  it.each([
    [
      "has ended",
      (id: string) => store.db.updateTable("links").set({ expires_at: "2000-01-01T00:00:00.000Z" }).where("id", "=", id).execute(),
    ],
    [
      "was used",
      (id: string) =>
        repos.links.use(id, clock.now().toISOString(), {
          hash: "h",
          until: "2099-01-01T00:00:00.000Z",
          userId: null,
          userStamp: null,
          tokenId: null,
        }),
    ],
  ])("makes a new link for a later try when the first one %s", async (_what, end) => {
    const first = await waiting();
    await end("link1");
    await retryNow(first);
    await expect.poll(states).toEqual(["sent"]);
    expect(sent[1]?.message.link?.url).toBe(`${PUBLIC}/link#secret-of-link2`);
    expect((await rows())[0]?.link_id).toBe("link2");
  });

  it.each(["", " before a restart"])("sends the run's address, and makes no other link, when one was revoked by hand%s", async (when) => {
    const first = await waiting();
    if (when) await first.queue.stop();
    await repos.links.revoke("link1", clock.now().toISOString());
    if (when) {
      ahead += WAIT + 1000;
      await setup();
    } else await retryNow(first);
    await expect.poll(states).toEqual(["sent"]);
    expect(sent[1]?.message.link?.url).toBe(`${PUBLIC}/runs/r_1`);
    expect(links).toHaveLength(1);
  });

  it("makes a new link once takeover links are switched off and on again", async () => {
    const first = await waiting();
    await first.channels.change("alerts", { takeoverLink: false });
    answer = async () => {
      throw new SendError("Slack answered 500");
    };
    await retryNow(first);
    await expect.poll(async () => (await channel()).failures).toBe(2);
    expect(await revoked("link1")).toBe(true);
    await first.channels.change("alerts", { takeoverLink: true });
    answer = async () => {};
    await retryNow(first);
    await expect.poll(states).toEqual(["sent"]);
    expect(sent.map((s) => s.message.link?.url)).toEqual([
      `${PUBLIC}/link#secret-of-link1`,
      `${PUBLIC}/runs/r_1`,
      `${PUBLIC}/link#secret-of-link2`,
    ]);
  });

  it("forgets the address of a message that was dropped while it waited", async () => {
    const first = await waiting();
    expect(first.queue.remembered()).toBe(1);
    await first.channels.change("alerts", { webhook: `${SLACK}z` });
    await retryNow(first);
    await expect.poll(() => first.queue.remembered()).toBe(0);
  });

  /** A try that is on its way until the test ends it. */
  function onTheWay() {
    let end = (_error?: Error) => {};
    answer = () =>
      new Promise<void>((resolve, reject) => {
        end = (error) => (error ? reject(error) : resolve());
      });
    return (error?: Error) => end(error);
  }

  it("neither counts nor remembers a message dropped while it was on its way", async () => {
    const { channels, queue, emit } = await setup({ retryMs: [WAIT, WAIT] });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK, takeoverLink: true });
    const end = onTheWay();
    await emit("run.needs_takeover", "otp");
    await expect.poll(() => sent.length).toBe(1);
    await channels.change("alerts", { webhook: `${SLACK}z` });
    end(new SendError("Slack answered 404"));
    await expect.poll(() => queue.remembered()).toBe(0);
    await settle();
    expect(await channel()).toMatchObject({ failures: 0, lastError: null, holdUntil: null });
  });

  it("never sends what was meant for one address to the one that replaced it", async () => {
    let release = () => {};
    let reading = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { channels, emit } = await setup({
      beforeSecret: () => {
        reading = true;
        return gate;
      },
    });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await emit("run.failed", "x");
    // The queue has read the channel, and is about to read its address.
    await expect.poll(() => reading).toBe(true);
    const changing = channels.change("alerts", { webhook: `${SLACK}z` });
    await Promise.race([changing, new Promise((r) => setTimeout(r, 300))]);
    release();
    await changing;
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]?.to).toMatchObject({ webhook: SLACK });
  });

  it("leaves another channel's links alone when it drops one's messages", async () => {
    const { channels, emit } = await setup({ retryMs: [WAIT, WAIT] });
    for (const name of ["alerts", "other"]) await channels.add({ name, kind: "slack", webhook: `${SLACK}-${name}`, takeoverLink: true });
    answer = async () => {
      throw new SendError("Slack answered 500");
    };
    await emit("run.needs_takeover", "otp");
    await expect.poll(async () => (await channel()).failures + (await channel("other")).failures).toBe(2);
    await channels.change("alerts", { paused: true });
    const left = await rows();
    expect(left).toHaveLength(1);
    expect(await revoked(left[0]?.link_id as string)).toBe(false);
    expect([await revoked("link1"), await revoked("link2")].sort()).toEqual([false, true]);
  });

  it.each([
    ["a day", 24 * 60 * 60_000],
    ["30 days", 30 * 24 * 60 * 60_000],
  ])("isn't held up, nor goes round, after the clock is set back %s", async (_what, back) => {
    const { channels, emit } = await setup({ retryMs: [100, 100] });
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    answer = async () => {
      throw new SendError("Slack answered 500");
    };
    await emit("run.failed", "x");
    await expect.poll(async () => (await channel()).failures).toBe(1);
    answer = async () => {};
    ahead = -back;
    const reads = vi.spyOn(repos.messages, "pending");
    // Both what waited and what's new go.
    await emit("run.failed", "y", "r_2");
    await expect.poll(states, { timeout: 2000 }).toEqual(["sent", "sent"]);
    await settle();
    expect(reads.mock.calls.length).toBeLessThan(10);
  });
});
