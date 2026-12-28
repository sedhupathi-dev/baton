/** Time as a dependency, so time-based behaviour (idle close, leases, expiry) is testable. */
export type Clock = { now: () => Date };
export const systemClock: Clock = { now: () => new Date() };

export const iso = (d: Date) => d.toISOString();
export const addMinutes = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);
export const minutesSince = (from: string, now: Date) => (now.getTime() - Date.parse(from)) / 60_000;
