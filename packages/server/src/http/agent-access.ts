/**
 * What an agent token may do with a profile (`agentAccess`), checked on every call. `ROUTE_ACCESS` says which routes
 * agents may call at all; this narrows the ones that reach a profile or its runs.
 */
import { type AgentAccess, ApiError, type ROUTE_ACCESS } from "@baton/shared";
import { MANUAL_NAME } from "../runs/runner/manual.ts";
import type { PolicyRouteName } from "./policy.ts";

type AgentRoute = {
  [N in PolicyRouteName]: "agent" extends (typeof ROUTE_ACCESS)[N][number] ? N : never;
}[PolicyRouteName];

/**
 * - `open`: reaches no single profile, or is always fine (giving a run back). Lists leave out what isn't theirs.
 * - `see`: anything but `none`.
 * - `fix`: an automation's run that is stuck (it waits for help, or is parked); with `full`, any run.
 * - `full`: only with `full`.
 */
type Need = "open" | "see" | "fix" | "full";

/** A route agents may call that isn't here fails TypeScript compilation. */
const NEEDS: Record<AgentRoute, Need> = {
  health: "open",
  status: "open",
  "session.get": "open",
  "profiles.list": "open",
  "automations.list": "open",
  "automations.get": "open",
  "stats.automations": "open",
  "runs.list": "open",
  "runs.release": "open",
  "runs.get": "see",
  "runs.log": "see",
  "runs.secrets": "see",
  "runs.claim": "fix",
  "runs.touch": "fix",
  "runs.resume": "fix",
  "runs.keep": "fix",
  "runs.park": "fix",
  "runs.page": "fix",
  "runs.file": "fix",
  "runs.start": "full",
  "runs.manual": "full",
  "runs.stop": "full",
};

export type AgentAccessDeps = {
  /** What agents may do with this profile; null when there's none. */
  accessTo: (profile: { id: string } | { name: string }) => Promise<AgentAccess | null>;
  run: (id: string) => Promise<{ profileId: string; profile: string; automation: string }>;
};

const refuse = (message: string): never => {
  throw new ApiError("forbidden", message);
};

export function agentAccess({ accessTo, run }: AgentAccessDeps) {
  return {
    /**
     * Throws when the profile this call reaches isn't open to agents for it. Returns how far they may go with it,
     * or null when it reaches none.
     */
    async check(route: PolicyRouteName, target: { run?: string; profile?: string }): Promise<AgentAccess | null> {
      const need: Need = Object.hasOwn(NEEDS, route) ? NEEDS[route as AgentRoute] : "full";
      if (need === "open") return null;
      const found = target.run === undefined ? undefined : await run(target.run);
      const profile = found?.profile ?? target.profile;
      if (profile === undefined) return refuse("This action is not allowed for agent tokens.");
      const access = await accessTo(found ? { id: found.profileId } : { name: profile });
      if (access === null) {
        // Nothing says what agents might do with the runs of a deleted profile. Starting one there says it's unknown.
        return found ? refuse(`Profile ${profile} no longer exists, so agent tokens can't reach its runs.`) : null;
      }
      if (access === "full") return access;
      if (access === "none") return refuse(`Agent tokens may not use profile ${profile} (its agentAccess is none).`);
      if (need === "full")
        return refuse(
          `Agent tokens may only take over runs that wait for help in profile ${profile}, not start or stop them (its agentAccess is fix).`,
        );
      if (need === "fix" && found?.automation === MANUAL_NAME)
        return refuse(
          `Agent tokens may only fix automations' runs in profile ${profile}, not use its browser freely (its agentAccess is fix).`,
        );
      return access;
    },
  };
}
