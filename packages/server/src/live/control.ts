import type { LiveControl } from "@baton/shared";

/** A run that owns a tab: its script drives it, or someone holds the run. */
export type TabOwner = {
  run: string;
  status: "running" | "needs_takeover";
  holder: { claimId: string; name: string; via: "web" | "cli" | "remote" } | null;
  /** The run's `until` check passed: it resumes by itself at this time unless the holder keeps control. */
  resumesAt?: string | null;
};

/** What the live view needs to know about a viewer to decide what they may do. */
export type ViewerIdentity = { id: string; name: string; claims: ReadonlySet<string> };

/**
 * Who controls a tab, from this viewer's side. A run's tab belongs to its script while it runs, and to whoever
 * holds the run while it waits; tabs no run owns belong to one viewer at a time (`manual`, null = free).
 */
export function controlOf(owner: TabOwner | null, viewer: ViewerIdentity, manual: ViewerIdentity | null): LiveControl {
  if (owner?.status === "running") return { you: false, by: { kind: "script", name: null }, run: owner.run };
  if (owner) {
    const h = owner.holder;
    if (!h) return { you: false, by: { kind: "nobody", name: null }, run: owner.run };
    return {
      you: viewer.claims.has(h.claimId),
      by: { kind: h.via === "web" ? "person" : "agent", name: h.name },
      run: owner.run,
      ...(owner.resumesAt ? { resumesAt: owner.resumesAt } : {}),
    };
  }
  if (!manual || manual.id === viewer.id) return { you: true, by: { kind: "person", name: viewer.name }, run: null };
  return { you: false, by: { kind: "person", name: manual.name }, run: null };
}

/** Why input was refused, in words for the person watching. */
export function refusal(c: LiveControl): string {
  switch (c.by.kind) {
    case "script":
      return `the script of run ${c.run} is in control of this tab; take control of the run first`;
    case "nobody":
      return `run ${c.run} waits for someone: take control of it first`;
    default:
      return `${c.by.name ?? "someone"} is in control of this tab; you're watching`;
  }
}
