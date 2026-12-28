import { siteHost } from "@baton/shared";

/** How many runs one profile takes at once (the group's `runsPerProfile`). */
export type ProfileRule = "one-at-a-time" | "one-per-site" | "unrestricted";

export type QueuedRun = {
  id: string;
  profile: string;
  /** The automation's sites; empty means the automation is its own site (see `lockSitesOf`). */
  sites: readonly string[];
  priority: number;
  /** It began before (woke from a rest, re-queued after a restart, resumed from parked). */
  started: boolean;
  createdAt: string;
  notBefore: string | null;
};

/** A run that holds its place on its profile: running, resting, or waiting for a takeover. */
export type HoldingRun = { id: string; profile: string; sites: readonly string[] };

export type OpenBrowser = { profile: string; held: boolean; idleSince: string | null };

export type SchedulerInput = {
  queued: readonly QueuedRun[];
  holding: readonly HoldingRun[];
  browsers: readonly OpenBrowser[];
  maxBrowsers: number;
  ruleOf: (profile: string) => ProfileRule;
  now: Date;
};

/** What to do now: runs to start (closing an idle browser first, to make room), and why the others wait. */
export type SchedulerPlan = {
  start: { run: string; closeFirst: string | null }[];
  waiting: Map<string, string>;
};

/** The sites a run counts as, for one-per-site: its automation's sites, or the automation itself. */
export const lockSitesOf = (automation: string, sites: readonly string[]) =>
  sites.length > 0 ? sites.map(siteHost) : [`automation:${automation}`];

function conflicts(rule: ProfileRule, a: readonly string[], b: readonly string[]): boolean {
  if (rule === "one-at-a-time") return true;
  if (rule === "unrestricted") return false;
  return a.some((site) => b.includes(site));
}

/** Higher priority first; at equal priority, runs that already started; then the oldest. */
export function queueOrder(a: QueuedRun, b: QueuedRun): number {
  return (
    b.priority - a.priority || Number(b.started) - Number(a.started) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

/**
 * Which queued runs start now. A run starts when its time has come, its profile's rule allows it next to the runs
 * holding that profile, and a browser is free: its profile's is open, fewer than `maxBrowsers` are open, or an
 * idle one (nobody holds it) can be closed to make room. Running runs are never stopped for anything.
 */
export function plan({ queued, holding, browsers, maxBrowsers, ruleOf, now }: SchedulerInput): SchedulerPlan {
  const start: SchedulerPlan["start"] = [];
  const waiting = new Map<string, string>();
  const holders = [...holding];
  const open = new Set(browsers.map((b) => b.profile));
  const idle = browsers
    .filter((b) => !b.held)
    .sort((a, b) => (a.idleSince ?? "").localeCompare(b.idleSince ?? ""))
    .map((b) => b.profile);
  let openCount = open.size;
  const due = (run: QueuedRun) => !run.notBefore || Date.parse(run.notBefore) <= now.getTime();
  // Idle browsers a due run will use aren't spare: closing one for another profile only makes that run wait.
  const wanted = new Set(queued.filter(due).map((r) => r.profile));

  for (const run of [...queued].sort(queueOrder)) {
    if (!due(run) && run.notBefore) {
      waiting.set(run.id, `starts at ${run.notBefore}`);
      continue;
    }
    const rule = ruleOf(run.profile);
    const busy = holders.find((h) => h.profile === run.profile && conflicts(rule, run.sites, h.sites));
    if (busy) {
      waiting.set(run.id, `${run.profile} is busy with ${busy.id} (${rule})`);
      continue;
    }
    let closeFirst: string | null = null;
    if (!open.has(run.profile)) {
      if (openCount >= maxBrowsers) {
        const spare = idle.find((p) => !wanted.has(p));
        if (spare === undefined) {
          waiting.set(run.id, `no free browser (${openCount} of ${maxBrowsers} in use)`);
          continue;
        }
        closeFirst = spare;
        idle.splice(idle.indexOf(spare), 1);
        open.delete(spare);
      } else {
        openCount++;
      }
      open.add(run.profile);
    }
    // Its browser is held from now on; it isn't spare any more.
    const idleAt = idle.indexOf(run.profile);
    if (idleAt >= 0) idle.splice(idleAt, 1);
    holders.push({ id: run.id, profile: run.profile, sites: run.sites });
    start.push({ run: run.id, closeFirst });
  }
  return { start, waiting };
}
