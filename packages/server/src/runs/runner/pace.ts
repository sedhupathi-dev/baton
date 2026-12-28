import { type Duration, ms } from "@baton/sdk";
import type { Pace } from "@baton/shared";
import type { Locator } from "playwright-core";

type Range = readonly [Duration, Duration];
export type PaceSpec = {
  /** Between keys, when typing. */
  key: Range;
  /** `ctx.pause()`. */
  pause: Range;
  /** Now and then, a longer pause instead (as when someone reads the next value). */
  think: Range;
  thinkChance: number;
};

/** The paces, tuned to look like a person working through a form; explicit waits and rests are never scaled. */
export const PACES: Record<Pace, PaceSpec> = {
  brisk: { key: [ms(20), ms(60)], pause: [ms(200), ms(700)], think: [ms(1000), ms(3000)], thinkChance: 0.08 },
  normal: { key: [ms(70), ms(220)], pause: [ms(400), ms(1500)], think: [ms(2000), ms(7000)], thinkChance: 0.12 },
  careful: { key: [ms(80), ms(250)], pause: [ms(600), ms(2000)], think: [ms(3000), ms(9000)], thinkChance: 0.15 },
};

/** Longer text is filled in one go, the way people paste a description rather than type it. */
export const TYPE_UP_TO = 40;

const within = ([lo, hi]: Range, rand: () => number) => (lo + rand() * (hi - lo)) as Duration;

/** How long `ctx.pause()` waits: usually a short gap, sometimes a think. */
export const pauseLength = (pace: Pace, rand: () => number = Math.random): Duration => {
  const p = PACES[pace];
  return rand() < p.thinkChance ? within(p.think, rand) : within(p.pause, rand);
};

export const keyGap = (pace: Pace, rand: () => number = Math.random): Duration => within(PACES[pace].key, rand);

/** `ctx.type`: replaces the field's value, key by key with gaps from the pace (long text in one go). */
export async function typeInto(
  field: Locator,
  text: string,
  { pace, wait, rand = Math.random }: { pace: Pace; wait: (d: Duration) => Promise<void>; rand?: () => number },
): Promise<void> {
  await field.fill("");
  if (text.length === 0) return;
  if (text.length > TYPE_UP_TO) {
    await field.fill(text);
    return;
  }
  for (const ch of text) {
    await field.pressSequentially(ch);
    await wait(keyGap(pace, rand));
  }
}
