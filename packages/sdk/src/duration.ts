declare const unit: unique symbol;

/** A length of time in milliseconds, made with `ms`, `seconds`, `minutes` or `hours` so the unit is never guessed. */
export type Duration = number & { readonly [unit]: "ms" };

function make(value: number, factor: number, what: string): Duration {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${what} must be a finite number ≥ 0, got ${value}`);
  return (value * factor) as Duration;
}

export const ms = (n: number): Duration => make(n, 1, "ms");
export const seconds = (n: number): Duration => make(n, 1000, "seconds");
export const minutes = (n: number): Duration => make(n, 60_000, "minutes");
export const hours = (n: number): Duration => make(n, 3_600_000, "hours");

/** One random length between `a` and `b` (inclusive), e.g. a break: `rest(between(minutes(10), minutes(25)), "open")`. */
export function between(a: Duration, b: Duration): Duration {
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  return (lo + Math.random() * (hi - lo)) as Duration;
}

/** One random whole number from `min` to `max`, both included, e.g. "a break every 8 to 12 items". */
export function randomInt(min: number, max: number): number {
  if (!Number.isInteger(min) || !Number.isInteger(max)) throw new RangeError("randomInt takes whole numbers");
  const [lo, hi] = min <= max ? [min, max] : [max, min];
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}
