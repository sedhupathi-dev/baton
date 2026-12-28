/** Claims this browser tab holds on runs (from `runs.claim`), kept for the tab's life so a reload keeps control. */
const PREFIX = "baton.claim.";
/** What storage refused to keep: in memory, for this page's life. */
const unstored = new Map<string, string>();

export function readClaim(runId: string): string | null {
  const kept = unstored.get(runId);
  if (kept) return kept;
  try {
    return sessionStorage.getItem(PREFIX + runId);
  } catch {
    return null;
  }
}

export function writeClaim(runId: string, claim: string | null): void {
  try {
    if (claim) sessionStorage.setItem(PREFIX + runId, claim);
    else sessionStorage.removeItem(PREFIX + runId);
    unstored.delete(runId);
  } catch {
    if (claim) unstored.set(runId, claim);
    else unstored.delete(runId);
  }
}

/** Forgets every claim: whoever signs in next in this tab didn't make them. */
export function clearClaims(): void {
  unstored.clear();
  try {
    const mine = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)).filter((k) => k?.startsWith(PREFIX));
    for (const key of mine) if (key) sessionStorage.removeItem(key);
  } catch {
    // storage refused: nothing was kept
  }
}

/** Every claim this tab holds (the live view sends them, so it knows which runs' tabs this page may control). */
export function allClaims(): string[] {
  const out: string[] = [...unstored.values()];
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      const value = key?.startsWith(PREFIX) ? sessionStorage.getItem(key) : null;
      if (value) out.push(value);
    }
  } catch {
    // storage refused
  }
  return out;
}
