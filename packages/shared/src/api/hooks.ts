import { z } from "zod";

/** Events a hook can follow. Run events carry the run id as their subject. */
export const HookEvent = z.enum([
  "run.queued",
  "run.started",
  "run.step",
  "run.needs_takeover",
  "run.control_requested",
  "run.claimed",
  "run.released",
  "run.resumed",
  "run.parked",
  "run.resting",
  "run.woke",
  "run.done",
  "run.failed",
  "run.stopped",
  "browser.opened",
  "browser.closed",
  "browser.gone",
]);
export type HookEvent = z.infer<typeof HookEvent>;

/**
 * What happens on those events: a shell command on the baton machine (the event as JSON on stdin; BATON_EVENT,
 * BATON_RUN_ID and BATON_HOME in its environment, so `baton …` inside it reaches this server), or a webhook
 * (the event POSTed as JSON).
 */
export const HookSpec = z
  .strictObject({
    on: z.array(HookEvent).min(1),
    command: z.string().min(1).max(4000).optional(),
    webhook: z.url().optional(),
  })
  .refine((h) => (h.command === undefined) !== (h.webhook === undefined), { message: "give either a command or a webhook" });
export type HookSpec = z.infer<typeof HookSpec>;

export const Hook = z.strictObject({
  id: z.string(),
  on: z.array(HookEvent),
  command: z.string().nullable(),
  webhook: z.string().nullable(),
  /** global: in settings; automation: in the automation's file; run: given when the run was started. */
  from: z.enum(["global", "automation", "run"]),
  createdAt: z.iso.datetime().nullable(),
});
export type Hook = z.infer<typeof Hook>;

/** The events a per-run hook follows when none are named. */
export const DEFAULT_RUN_HOOK_EVENTS: HookEvent[] = ["run.needs_takeover", "run.parked", "run.done", "run.failed", "run.stopped"];
