import type { SecretScopeKind } from "./crypto.ts";

const PRECEDENCE: Record<SecretScopeKind, number> = {
  profile: 3,
  group: 2,
  global: 1,
  // Never looked up with the others.
  system: 0,
};

/** Picks the winning secret across scopes: profile > group > global. */
export function pickSecret<T extends { scope: SecretScopeKind }>(candidates: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const item of candidates) {
    if (!best || PRECEDENCE[item.scope] > PRECEDENCE[best.scope]) {
      best = item;
    }
  }
  return best;
}

/**
 * Merges secrets visible at `targetScope` (own + inherited), keeping the winning entry per name
 * (`profile > group > global`), marking whether each came from a broader scope, and sorting by name.
 */
export function mergeScopedSecrets<T extends { name: string; scope: SecretScopeKind }>(
  targetScope: SecretScopeKind,
  rows: readonly T[],
): Array<T & { inherited: boolean }> {
  const byName = new Map<string, T>();
  for (const row of rows) {
    const existing = byName.get(row.name);
    if (!existing || PRECEDENCE[row.scope] > PRECEDENCE[existing.scope]) {
      byName.set(row.name, row);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).map((row) => ({ ...row, inherited: row.scope !== targetScope }));
}
