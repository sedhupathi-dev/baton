/**
 * A run process: started by the server with an IPC channel, one per run (or per automation file read). Loads the
 * automation, attaches to the profile's browser over CDP, runs the steps in its own tab, and reports everything
 * to the server, which is the only one that writes the database and the run folder.
 */

import { stripVTControlCharacters } from "node:util";
import type { SolvedCheck } from "@baton/sdk";
import { FileStem, type LogLevel, type RunError } from "@baton/shared";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { browserWsUrl, connectCdp } from "../../live/cdp.ts";
import { type FromRunner, ToRunner } from "../protocol.ts";
import { captureEnd, captureFailure, runError, savePicture } from "./capture.ts";
import { describeAutomation, loadAutomation } from "./describe.ts";
import { refuseDirectRequests } from "./direct-requests.ts";
import { automationAt } from "./manual.ts";
import { checkUrls, isConnectionError, isTimeout, online, waitForConnection } from "./network.ts";
import { onlineThroughBrowser } from "./online-through-browser.ts";
import { pauseLength, typeInto } from "./pace.ts";
import { ToolForbiddenError } from "./read-back.ts";
import { installScreens } from "./screens.ts";
import { abortableWait, type ControlRequest, Handover, runSteps } from "./steps.ts";
import { findTab, targetIdOf } from "./tabs.ts";
import { openToolSession, type ToolSession } from "./tool.ts";

type Start = Extract<ToRunner, { type: "start" }>;

function send(message: FromRunner): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error("a run process needs an IPC channel to the server"));
    process.send(message, undefined, {}, (e) => (e ? reject(e) : resolve()));
  });
}

async function finish(code: number): Promise<never> {
  process.disconnect?.();
  process.exit(code);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Every value this process was given: pictures cover them. Kept in memory only. */
const givenValues = new Set<string>();
let redactSelectors: readonly string[] = [];
const cover = () => ({ selectors: redactSelectors, values: [...givenValues] });

let nextSecretReqId = 0;
const pendingSecrets = new Map<string, { resolve: (value: string) => void; reject: (err: Error) => void }>();

function requestSecret(name: string): Promise<string> {
  const id = `sec_${++nextSecretReqId}`;
  return new Promise((resolve, reject) => {
    pendingSecrets.set(id, { resolve, reject });
    send({ type: "secret_get", id, name }).catch((err: unknown) => {
      pendingSecrets.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function rejectPendingSecrets(reason: string) {
  for (const [, pending] of pendingSecrets) pending.reject(new Error(reason));
  pendingSecrets.clear();
}

async function describe(path: string) {
  try {
    await send({ type: "described", info: describeAutomation(await loadAutomation(path)) });
  } catch (e) {
    await send({ type: "describe_failed", error: message(e) });
  }
  await finish(0);
}

let toolSessionPromise: Promise<ToolSession> | null = null;
let toolSession: ToolSession | null = null;
let toolQueue = Promise.resolve();
let toolBusy = false;
let toolStopping = false;

function startToolSession(m: Extract<ToRunner, { type: "tool_open" }>) {
  toolSessionPromise = openToolSession(
    m,
    send,
    () => {
      // Tab closed or browser disconnected: exit once idle (a running command will send tool_failed first).
      if (!toolBusy) void finish(0);
    },
    requestSecret,
    () => [...givenValues],
  );
  toolSessionPromise.then(
    (s) => {
      toolSession = s;
      if (toolStopping) void s.close().finally(() => finish(0));
    },
    () => {},
  );
}

function enqueueTool(m: Extract<ToRunner, { type: "tool" }>) {
  toolQueue = toolQueue.then(async () => {
    if (toolStopping) return;
    toolBusy = true;
    let shouldExit = false;
    try {
      if (!toolSessionPromise) throw new Error("page session was not opened");
      const session = await toolSessionPromise;
      await session.run(m);
      shouldExit = session.shouldExit();
    } catch (e) {
      shouldExit = !toolSession || toolSession.shouldExit();
      await send({
        type: "tool_failed",
        id: m.id,
        error: stripVTControlCharacters(message(e)),
        ...(e instanceof ToolForbiddenError ? { code: "forbidden" as const } : {}),
        ...(shouldExit ? { closing: true } : {}),
      }).catch(() => {});
    } finally {
      toolBusy = false;
    }
    if (shouldExit || toolStopping) {
      await toolSession?.close();
      await finish(0);
    }
  });
}

async function stopToolSession() {
  toolStopping = true;
  await toolSession?.close();
  await finish(0);
}

const stop = new AbortController();
/** Taking control from the script: the pending request, and "now" cutting the current step off. */
let pendingControl: ControlRequest | null = null;
const takeNow = new AbortController();
let browserGone = false;
/** While a waiting run's `until` is checked: whether to check now (not while an agent holds the run). */
let watchOn = true;

/** How often a waiting run's `until` is checked, and how long one check may take. */
const SOLVED_POLL_MS = 2_000;
const SOLVED_CHECK_MS = 5_000;
/** How often the connection is checked while it's down. */
const OFFLINE_POLL_MS = 15_000;

async function run(start: Start) {
  const where = { step: null as string | null, itemIndex: null as number | null };
  const log = (level: LogLevel, text: string, at: { step: string | null; itemIndex: number | null } = where) =>
    void send({ type: "log", line: { at: new Date().toISOString(), level, step: at.step, item: at.itemIndex, message: text } }).catch(
      () => {},
    );
  const save = (name: string, data: Uint8Array) => send({ type: "file", name, data });

  let automation: Awaited<ReturnType<typeof loadAutomation>>;
  try {
    automation = await automationAt(start.automationPath);
  } catch (e) {
    await send({ type: "end", ending: { status: "failed", reason: message(e), error: null } });
    return finish(0);
  }

  let page: Page | null = null;
  let context: BrowserContext;
  try {
    // The profile's own download folder: Playwright would otherwise set a temp folder of its own for the whole
    // browser, and the last connection (another run, a page command) would get every run's downloads.
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${start.cdpPort}`, { artifactsDir: start.downloadsDir });
    browser.on("disconnected", () => {
      browserGone = true;
      stop.abort(new Error("the browser closed"));
    });
    const existing = browser.contexts()[0];
    if (!existing) throw new Error("the browser has no default context");
    context = existing;
    if (start.proxied) refuseDirectRequests(context);
    page = start.targetId ? await findTab(context, start.targetId) : null;
    if (start.targetId && !page) log("warn", "the run's tab is gone; going on in a new tab");
    page ??= await context.newPage();
    await send({ type: "tab", targetId: await targetIdOf(context, page) });
  } catch (e) {
    await send({ type: "end", ending: { status: "failed", reason: `could not open a tab in the browser: ${message(e)}`, error: null } });
    return finish(0);
  }
  const tab = page;

  const consoleEntry = (kind: "console" | "pageerror" | "requestfailed", text: string, url: string | null) =>
    void send({ type: "console", entry: { at: new Date().toISOString(), kind, text, url } }).catch(() => {});
  tab.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") consoleEntry("console", `${m.type()}: ${m.text()}`, m.location().url || null);
  });
  tab.on("pageerror", (e) => consoleEntry("pageerror", e.message, tab.url()));
  tab.on("requestfailed", (r) => consoleEntry("requestfailed", `${r.method()} ${r.failure()?.errorText ?? "failed"}`, r.url()));
  // Each page the tab moves to, so the log shows when a page left a form.
  let lastPage = "";
  tab.on("framenavigated", (frame) => {
    if (frame !== tab.mainFrame()) return;
    let shown: string;
    try {
      const url = new URL(frame.url());
      shown = url.protocol === "about:" ? url.href : `${url.host}${url.pathname}`;
    } catch {
      return;
    }
    if (shown === lastPage) return;
    lastPage = shown;
    log("info", `page → ${shown}`);
  });

  // Screens: a handover from one ends the step at once (raced with the step, like a stop).
  let screenHandover: (h: Handover) => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    screenHandover = reject;
  });
  interrupted.catch(() => {});
  const screens = await installScreens(tab, automation.screens ?? {}, {
    log: (level, text) => log(level, text),
    picture: (name) => savePicture(tab, `${name}.png`, cover(), save, (m) => log("warn", m)),
    handover: (h) => screenHandover(new Handover(h.reason, h.until)),
  });

  const urls = () => checkUrls(automation.network ? automation.network.check : undefined, automation.sites ?? [], tab.url());
  // A proxied profile's sites are only ever asked through its browser.
  const isOnline = () =>
    start.proxied ? onlineThroughBrowser(urls(), async () => connectCdp(await browserWsUrl(start.cdpPort))) : online(urls());
  const wait = (d: number) => abortableWait(d, stop.signal);

  const ending = await runSteps({
    automation,
    input: start.input,
    savedState: start.state,
    position: start.position,
    unfinishedStep: start.unfinishedStep,
    browserContext: (at) => ({
      page: tab,
      context,
      run: { id: start.runId, profile: start.profile },
      wait,
      pace: start.pace,
      type: (field, text) => typeInto(field, text, { pace: start.pace, wait }),
      pause: () => wait(pauseLength(start.pace)),
      screenshot: async (name) => {
        const stem = FileStem.safeParse(name);
        if (!stem.success) throw new Error(`screenshot name "${name}": ${stem.error.issues[0]?.message}`);
        // Agent tokens may download files with this prefix, so only their own pictures carry it.
        if (stem.data.startsWith("agent-")) throw new Error(`screenshot name "${name}": names starting with "agent-" are baton's own`);
        await savePicture(tab, `${stem.data}.png`, cover(), save, (m) => log("warn", m, at));
      },
      log: {
        info: (m) => log("info", m, at),
        warn: (m) => log("warn", m, at),
        error: (m) => log("error", m, at),
      },
      secret: requestSecret,
    }),
    report: {
      started: async (step, itemIndex, itemsTotal) => {
        where.step = step;
        where.itemIndex = itemIndex;
        await send({ type: "started", step, itemIndex, itemsTotal });
      },
      checkpoint: (position, state) => send({ type: "checkpoint", position, state }),
      log: (level, text, at) => log(level, text, at),
    },
    signal: stop.signal,
    control: { pending: () => pendingControl, now: takeNow.signal },
    handoverAtEnd: start.handoverAtEnd,
    interrupted,
    network: {
      dropped: async (error) => isConnectionError(error.message, start.proxied) || (isTimeout(error) && !(await isOnline())),
      waitForConnection: (upTo) => waitForConnection({ isOnline, wait, upTo, pollMs: OFFLINE_POLL_MS }),
      status: (text) => void send({ type: "status", text }).catch(() => {}),
    },
  });
  screens.disarm();

  switch (ending.status) {
    case "needs_takeover": {
      // The tab stays as it is, so a person or an agent sees exactly where it stopped. A hold at the end isn't a
      // failure: an info line and a plain screenshot.
      const atEnd = ending.atEnd === true;
      log(atEnd ? "info" : "error", ending.reason, { step: ending.step, itemIndex: where.itemIndex });
      let error: RunError | null = null;
      const warn = (m: string) => log("warn", m);
      if (atEnd) await captureEnd(tab, save, cover(), warn);
      else error = await captureFailure(tab, ending.step, ending.reason, ending.error, save, cover(), warn);
      const until = ending.until;
      await send({
        type: "end",
        ending: {
          status: "needs_takeover",
          reason: ending.reason,
          error,
          state: ending.state,
          resumesWhenSolved: until !== null,
          ...(atEnd ? { atEnd: true } : {}),
        },
      });
      // With an `until`, this process stays to check it while the run waits; the server stops it otherwise.
      if (until) await watchUntilSolved(tab, until);
      break;
    }
    case "failed": {
      log("error", ending.reason);
      await send({
        type: "end",
        ending: { status: "failed", reason: ending.reason, error: runError(ending.error, ending.reason, null, null) },
      });
      await closeTab(context, tab);
      break;
    }
    case "resting":
      // The break: this tab closes; the server lets the browser go and starts the run again later, at its saved step.
      await closeTab(context, tab);
      await send({ type: "end", ending: { status: "resting", restMs: ending.restMs, state: ending.state } });
      break;
    case "done":
      log("info", "done");
      await closeTab(context, tab);
      await send({ type: "end", ending: { status: "done", result: ending.result ?? null, state: ending.state } });
      break;
    case "stopped":
      if (browserGone) {
        const reason = "the browser closed while the run was running";
        log("error", reason);
        await send({ type: "end", ending: { status: "failed", reason, error: null } });
        break;
      }
      await closeTab(context, tab);
      await send({ type: "end", ending: { status: "stopped" } });
      break;
  }
  return finish(0);
}

/**
 * Checks a waiting run's `until` every 2 s (while the server says to) and says `solved` when it passes. Ends when
 * the run is stopped or resumed (the server sends `stop`), or the tab or the browser goes away. A check that throws
 * or takes too long counts as "not yet".
 */
async function watchUntilSolved(tab: Page, until: SolvedCheck) {
  while (!stop.signal.aborted && !tab.isClosed()) {
    if (watchOn) {
      const solved = await Promise.race([
        until(tab).then(
          (ok) => ok === true,
          () => false,
        ),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), SOLVED_CHECK_MS).unref()),
      ]);
      if (solved && !stop.signal.aborted) {
        // The server resumes the run (and stops this process), or the person keeps control: then it says when
        // to check again.
        watchOn = false;
        await send({ type: "solved" });
      }
    }
    await abortableWait(SOLVED_POLL_MS, stop.signal).catch(() => {});
  }
}

/** Closes the run's tab; the browser's last tab is emptied instead, since closing it would quit the browser. */
async function closeTab(context: BrowserContext, tab: Page) {
  if (tab.isClosed()) return;
  if (context.pages().length > 1) await tab.close().catch(() => {});
  else await tab.goto("about:blank").catch(() => {});
}

let begun = false;
process.on("message", (raw) => {
  const parsed = ToRunner.safeParse(raw);
  if (!parsed.success) return;
  const m = parsed.data;
  if (m.type === "secret_value") {
    const pending = pendingSecrets.get(m.id);
    if (pending) {
      pendingSecrets.delete(m.id);
      if (m.ok && m.value !== undefined) {
        givenValues.add(m.value);
        pending.resolve(m.value);
      } else pending.reject(new Error(m.error ?? "could not read secret"));
    }
    return;
  }
  if (m.type === "stop") {
    rejectPendingSecrets("run stopped");
    if (toolSessionPromise) {
      void stopToolSession();
      return;
    }
    stop.abort(new Error("stopped"));
    return;
  }
  if (m.type === "watch") {
    watchOn = m.on;
    return;
  }
  if (m.type === "control") {
    pendingControl = m.request;
    if (m.request?.when === "now") takeNow.abort(new Error(`taken over by ${m.request.by}`));
    return;
  }
  if (m.type === "tool") {
    if (m.secretPayload) givenValues.add(m.secretPayload.value);
    if (toolSessionPromise) enqueueTool(m);
    return;
  }
  if (m.type === "tool_ack") {
    if (toolSessionPromise) {
      toolQueue = toolQueue.then(() => {
        toolSession?.ack(m.id);
      });
    }
    return;
  }
  if (begun) return;
  begun = true;
  if (m.type === "tool_open") {
    startToolSession(m);
    return;
  }
  if (m.type === "start" && m.cover) {
    redactSelectors = m.cover.selectors;
    for (const value of m.cover.values) givenValues.add(value);
  }
  const work = m.type === "describe" ? describe(m.path) : run(m);
  work.catch(async (e: unknown) => {
    await send({ type: "end", ending: { status: "failed", reason: `the run process failed: ${message(e)}`, error: null } }).catch(() => {});
    await finish(1);
  });
});
// The server went away: stop, and leave the tab as it is (the next server start marks the run for a takeover).
process.on("disconnect", () => process.exit(0));
