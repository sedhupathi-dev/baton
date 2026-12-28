/** When a signed-in browser's session ends. API tokens don't end. */
export type SessionLimits = { idleDays: number; maxDays: number };

/** From outside the local network a session ends sooner, whatever the settings say. */
export const OUTSIDE_LIMITS: SessionLimits = { idleDays: 7, maxDays: 30 };

const DAY_MS = 24 * 60 * 60 * 1000;

export function sessionEnded(
  session: { createdAt: string; lastUsedAt: string | null; sessionSince: string | null },
  settings: SessionLimits,
  { outside, now }: { outside: boolean; now: Date },
): boolean {
  const idleDays = outside ? Math.min(settings.idleDays, OUTSIDE_LIMITS.idleDays) : settings.idleDays;
  const maxDays = outside ? Math.min(settings.maxDays, OUTSIDE_LIMITS.maxDays) : settings.maxDays;
  // `sessionSince`: sessions from before they could end count from the upgrade.
  const since = Date.parse(session.sessionSince ?? session.createdAt);
  const used = Math.max(since, session.lastUsedAt ? Date.parse(session.lastUsedAt) : since);
  return now.getTime() - since >= maxDays * DAY_MS || now.getTime() - used >= idleDays * DAY_MS;
}
