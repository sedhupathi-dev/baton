import { z } from "zod";

/** Which kinds of trouble the site shows. Tests switch them per run; everything is off by default. */
export const Scenario = z.object({
  /** Announcement modal on each page view: never, always, or with this probability (0–1). */
  popup: z.union([z.literal("never"), z.literal("always"), z.number().min(0).max(1)]).default("never"),
  /** Cookie banner until it's accepted. */
  cookieBanner: z.boolean().default(false),
  /** Product tour dialog on the dashboard until it's skipped. */
  tour: z.boolean().default(false),
  /** "Verify you are human" over every signed-in page until it's ticked. */
  captcha: z.boolean().default(false),
  /**
   * For this long from when it's set, every page request (not HEAD) loses its connection: the browser sees
   * net::ERR_EMPTY_RESPONSE once its own quiet retries give up. 0 = never.
   */
  offlineForMs: z.number().int().min(0).max(600_000).default(0),
  /** Ask for a one-time code after the password. */
  otp: z.boolean().default(false),
  /** `b` is the "changed page": renamed button and label on the listing form. */
  variant: z.enum(["a", "b"]).default("a"),
  /** Added to every page and form response. */
  latencyMs: z.number().int().min(0).max(60_000).default(0),
  /** Share of page requests answered with 503 (0–1). */
  failRate: z.number().min(0).max(1).default(0),
  /** Sessions expire after this long; null = never. */
  sessionTtlMs: z.number().int().positive().nullable().default(null),
  /** Seed for the random choices (popup, failures), so a test repeats exactly. */
  seed: z.number().int().default(1),
});
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;

export const defaultScenario = (): Scenario => Scenario.parse({});
