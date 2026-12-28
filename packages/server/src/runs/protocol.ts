import { AutomationInfo, LogLine, Pace, PageResult, RunError, SinglePageCommand, TakeWhen } from "@baton/shared";
import { z } from "zod";

/**
 * Messages between the server and a run process (Node IPC, structured clone). Both sides parse what they
 * receive, so a mismatch shows up as a clear error instead of an undefined field.
 */
export const Position = z.strictObject({ step: z.string(), itemIndex: z.int().min(0), restarts: z.int().min(0) });

export const Cover = z.strictObject({ selectors: z.array(z.string()), values: z.array(z.string()) });

export const ToRunner = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"),
    runId: z.string(),
    profile: z.string(),
    automationPath: z.string(),
    cdpPort: z.int(),
    /** The profile's download folder (see `downloadDir`); every connection to the browser uses the same one. */
    downloadsDir: z.string(),
    input: z.unknown(),
    state: z.unknown(),
    position: Position.nullable(),
    unfinishedStep: z.string().nullable(),
    /** Go on in this tab (a resumed takeover keeps its screen); null opens a new one. */
    targetId: z.string().nullable(),
    pace: Pace,
    /** When the steps would finish, hand over instead (on the last page). */
    handoverAtEnd: z.boolean(),
    /** Pictures: the profile's `redactSelectors`, and values the run was already given. Never stored or logged. */
    cover: Cover.optional(),
    /** The browser goes through a proxy: the script's own requests, which wouldn't, are refused. */
    proxied: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal("describe"), path: z.string() }),
  /** Starts a kept page-tool session in a waiting run's tab (one process per claim, reused across commands). */
  z.strictObject({
    type: z.literal("tool_open"),
    runId: z.string(),
    profile: z.string(),
    automationPath: z.string(),
    cdpPort: z.int(),
    downloadsDir: z.string(),
    targetId: z.string(),
    input: z.unknown(),
    state: z.unknown(),
    itemIndex: z.int(),
    proxied: z.boolean().optional(),
  }),
  /** One page command in an already-open page-tool session. */
  z.strictObject({
    type: z.literal("tool"),
    id: z.string(),
    command: SinglePageCommand,
    /** For screenshots: the file name to use in the run's folder. */
    fileName: z.string(),
    /** Agent token limit: refuse to read or act on non-http(s)/about:blank tabs and disallowed commands. */
    httpOnly: z.boolean().optional(),
    /** Agent token on a profile with stored secrets: refuse what could reveal a value piece by piece (`runner/read-back.ts`). */
    noReadBack: z.boolean().optional(),
    /** For screenshots: what to cover. Its values are for this picture only, never stored or logged. */
    cover: Cover.optional(),
    /** One-shot decrypted secret payload for a `fillSecret` command; never stored or logged by the runner. */
    secretPayload: z.strictObject({ value: z.string(), sites: z.array(z.string()) }).optional(),
  }),
  /** Confirms a snapshot's text was delivered to the caller so it may become the `changes` comparison base. */
  z.strictObject({
    type: z.literal("tool_ack"),
    id: z.string(),
  }),
  z.strictObject({ type: z.literal("stop") }),
  /** For a run waiting with an `until` check: check now (true), or not while an agent holds the run (false). */
  z.strictObject({ type: z.literal("watch"), on: z.boolean() }),
  /** Someone wants control (null: the request was cancelled). */
  z.strictObject({
    type: z.literal("control"),
    request: z.strictObject({ when: TakeWhen, by: z.string() }).nullable(),
  }),
  /** Server's answer to a `secret_get` request from a step or takeover action. */
  z.strictObject({
    type: z.literal("secret_value"),
    id: z.string(),
    ok: z.boolean(),
    value: z.string().optional(),
    error: z.string().optional(),
  }),
]);
export type ToRunner = z.infer<typeof ToRunner>;

export const ConsoleEntry = z.strictObject({
  at: z.iso.datetime(),
  kind: z.enum(["console", "pageerror", "requestfailed"]),
  text: z.string(),
  url: z.string().nullable(),
});
export type ConsoleEntry = z.infer<typeof ConsoleEntry>;

export const Ending = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("done"), result: z.unknown(), state: z.unknown() }),
  z.strictObject({
    status: z.literal("needs_takeover"),
    reason: z.string(),
    error: RunError.nullable(),
    state: z.unknown(),
    /** The process stays to check the automation's `until`, and says `solved` when it passes. */
    resumesWhenSolved: z.boolean().optional(),
    /** After the last item: nothing went wrong, the run waits to be looked at (resuming finishes it). */
    atEnd: z.boolean().optional(),
  }),
  z.strictObject({ status: z.literal("failed"), reason: z.string(), error: RunError.nullable() }),
  z.strictObject({ status: z.literal("stopped") }),
  /** A break: the process ends, and the run goes on at its saved position after `restMs`. */
  z.strictObject({ status: z.literal("resting"), restMs: z.number().min(0), state: z.unknown() }),
]);
export type RunEnding = z.infer<typeof Ending>;

export const FromRunner = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("described"), info: AutomationInfo }),
  z.strictObject({ type: z.literal("describe_failed"), error: z.string() }),
  /** The CDP target id of the run's own tab, so the server can close it later. */
  z.strictObject({ type: z.literal("tab"), targetId: z.string() }),
  z.strictObject({ type: z.literal("started"), step: z.string(), itemIndex: z.int(), itemsTotal: z.int().nullable() }),
  z.strictObject({ type: z.literal("checkpoint"), position: Position, state: z.unknown() }),
  z.strictObject({ type: z.literal("log"), line: LogLine }),
  z.strictObject({ type: z.literal("console"), entry: ConsoleEntry }),
  z.strictObject({
    type: z.literal("file"),
    name: z.string(),
    data: z.custom<Uint8Array>((v) => v instanceof Uint8Array, "expected bytes"),
  }),
  z.strictObject({ type: z.literal("end"), ending: Ending }),
  /** What the running run waits on ("offline since …"), null when it's working again. */
  z.strictObject({ type: z.literal("status"), text: z.string().nullable() }),
  /** After a takeover `end`: the `until` check passed. */
  z.strictObject({ type: z.literal("solved") }),
  /** Script (`ctx.secret(name)`) asks the server for a secret value for this run's profile. */
  z.strictObject({ type: z.literal("secret_get"), id: z.string(), name: z.string() }),
  z.strictObject({
    type: z.literal("tool_done"),
    id: z.string(),
    result: PageResult.omit({ file: true }).extend({ file: z.string().nullable() }),
    /** True when the process is closing itself after this command (e.g. `addInitScript` was used). */
    closing: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("tool_failed"),
    id: z.string(),
    error: z.string(),
    code: z.enum(["page_failed", "forbidden"]).optional(),
    closing: z.boolean().optional(),
  }),
]);
export type FromRunner = z.infer<typeof FromRunner>;
