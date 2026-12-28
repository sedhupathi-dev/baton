import type { HookSpec, Pace } from "@baton/shared";
import type { BrowserContext, Locator, Page } from "playwright-core";
import type { z } from "zod";
import type { Duration } from "./duration.ts";

/** What a step returns: the name of the next step, or `"done"` (the item, or the whole run, is finished). */
export type Next<N extends string> = N | "done";

/**
 * A break, made with `ctx.rest`: the run gives its browser back (it closes, unless another run is using it) and
 * goes on at `next` once the time is up, in a fresh tab. `"done"` goes on with the next item.
 */
export type Rest<N extends string> = { readonly kind: "rest"; readonly ms: Duration; readonly next: Next<N> };

export const isRest = (value: unknown): value is Rest<string> =>
  typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "rest";

export type RunLog = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** Everything a step gets. `I` input, `S` state, `T` the current item (undefined without `items`), `N` step names. */
export type StepContext<I, S, T, N extends string = string> = {
  /** The run's own tab in the profile's browser. */
  readonly page: Page;
  readonly context: BrowserContext;
  /** The run's input, validated by the `input` schema. */
  readonly input: I;
  /** Saved after every step; the next step (and a later resume) sees what this one left. */
  state: S;
  /** The item being worked on (`items`); undefined when the automation has no items. */
  readonly item: T;
  /** 0-based position of `item`. */
  readonly itemIndex: number;
  readonly run: { readonly id: string; readonly profile: string };
  /** The step running now. */
  readonly step: string;
  readonly log: RunLog;
  /** Saves a picture of the tab as `<name>.png` in the run's folder. */
  screenshot: (name: string) => Promise<void>;
  /** A pause that keeps the browser (the run stays running); stopping the run ends it early. */
  wait: (duration: Duration) => Promise<void>;
  /** A break that closes the browser: `return rest(between(minutes(10), minutes(25)), "open")`. */
  rest: (duration: Duration, next: Next<N>) => Rest<N>;
  /**
   * Stops here on purpose for a person or an agent, with the screen kept. Use as `return handover("…")`. With
   * `until`, baton resumes the run at this step by itself once the check passes (a person signed in, say).
   */
  handover: (reason: string, options?: HandoverOptions) => Promise<never>;
  /**
   * Types into a field key by key, with gaps from the run's pace, replacing what's there. Text longer than 40
   * characters is filled in one go, the way people paste a long description.
   */
  type: (field: Locator, text: string) => Promise<void>;
  /** A short pause between actions, now and then a longer one, from the run's pace. */
  pause: () => Promise<void>;
  /** The run's pace (`brisk`, `normal` or `careful`). */
  readonly pace: Pace;
  /** Starts the current item again from the first step (limited by `restartLimit`). */
  restartItem: (reason: string) => never;
  /** Aborted when the run is stopped; pass it to long waits of your own. */
  readonly signal: AbortSignal;
  /**
   * Fetches a stored secret by name for this run's profile (works for secrets with or without `sites`).
   * Throws a clear error if the secret does not exist or the key cannot decrypt it.
   */
  secret: (name: string) => Promise<string>;
};

/** What an action gets: the run's tab and data; state is read-only (actions help a takeover, they don't move the run). */
export type ActionContext<I, S, T> = Pick<
  StepContext<I, S, T, string>,
  "page" | "context" | "input" | "item" | "itemIndex" | "run" | "log" | "secret"
> & {
  readonly state: S;
};

/** A command for whoever holds a takeover: shown in the web UI, run with `baton page action`. */
export type Action<C> = { describe?: string; run: (ctx: C) => Promise<void> };

export type StepRun<C, N extends string> = (ctx: C) => Promise<Next<N> | Rest<N>>;

/**
 * A step that must not run twice for the same item (a submit, a payment, a count). If the run was cut off inside
 * it, baton never runs it again by itself: with `outcome`, it asks you first whether it already happened (return
 * the step to go on with, or null to run it again); without, the run stops for a takeover.
 */
export type Once<C, N extends string> = true | { outcome: (ctx: C) => Promise<Next<N> | null> };

export type StepOptions<C, N extends string> = {
  describe?: string;
  once?: Once<C, N>;
  /** An error whose message matches starts the item over instead of stopping the run. */
  restartOn?: RegExp;
  /** false: a dropped connection stops this step for a takeover instead of waiting and running it again. */
  network?: false;
  run: StepRun<C, N>;
};

/** Whether a waiting run's problem is solved; it only looks at the page and never clicks. */
export type SolvedCheck = (page: Page) => Promise<boolean>;

export type HandoverOptions = {
  /** Checked every 2 s while the run waits; once true, baton resumes the run at the step that stopped. */
  until?: SolvedCheck;
};

/**
 * Something that can show up over any step: a cookie banner, an announcement, a captcha. Either baton closes it
 * (`close`: the control to click, or `"Escape"`) and the step goes on, or the step stops for a takeover
 * (`handover`: the reason), optionally resuming by itself once `until` passes.
 */
export type Screen = {
  describe?: string;
  /** Where the screen is when it shows; checked before each action and assertion of a step. */
  find: (page: Page) => Locator;
} & (
  | { close: ((screen: Locator) => Locator) | "Escape"; handover?: never; until?: never }
  | { handover: string; until?: SolvedCheck; close?: never }
);

/** What happens when a step fails because the connection dropped. */
export type NetworkOptions = {
  /** How long to wait before each new try; one entry per try (default 30 s, 2 min, 5 min). */
  retryAfter?: readonly Duration[];
  /** Before each try, how long to wait for the connection to come back (default 30 min). */
  offlineUpTo?: Duration;
  /** A URL that answers while the connection works (default: the automation's sites, else the failing page's site). */
  check?: string;
};

/** A step is a function, or an object with options around the function. */
export type Step<C, N extends string> = StepRun<C, N> | StepOptions<C, N>;

export type AnySchema = z.ZodType;
type Ctx<IS extends AnySchema, SS extends AnySchema, T, N extends string> = StepContext<z.output<IS>, z.output<SS>, T, N>;

export type AutomationDefinition<N extends string, IS extends AnySchema, SS extends AnySchema, T, R> = {
  /** Lowercase letters, digits and dashes: how runs and the CLI name it. */
  name: string;
  describe?: string;
  /**
   * The sites it works on (domains, or URLs whose host is used). With the group's `one-per-site` rule, two runs on
   * one profile wait for each other when their sites share a domain. None: the automation counts as its own site.
   */
  sites?: readonly string[];
  input: IS;
  /** The state saved after every step. Fields need defaults: a run starts from `state.parse({})`. */
  state?: SS;
  /** Runs the steps once per item, from `start` each time. */
  items?: (input: z.output<IS>) => readonly T[];
  /** How many times one item may start over (default 1). */
  restartLimit?: number;
  start: NoInfer<N>;
  steps: { [K in N]: Step<Ctx<IS, SS, T, NoInfer<N>>, NoInfer<N>> };
  /** What the run hands back when it's done (shown by `baton runs show` and the API). */
  result?: (state: z.output<SS>, input: z.output<IS>) => R;
  /**
   * Hooks that come with this automation: a shell command or a webhook on run events, e.g.
   * `{ on: ["run.needs_takeover"], command: "my-agent" }`. They run with the global and per-run hooks.
   */
  hooks?: readonly HookSpec[];
  /** Commands for a takeover, e.g. "discard-draft". Names: lowercase letters, digits and dashes. */
  actions?: Record<string, Action<ActionContext<z.output<IS>, z.output<SS>, T>>>;
  /** Popups and warning screens to watch for during every step, by name (lowercase letters, digits and dashes). */
  screens?: Record<string, Screen>;
  /** A dropped connection: wait for it and run the step again (the default), or `false` to stop for a takeover. */
  network?: NetworkOptions | false;
  /** How fast `ctx.type` and `ctx.pause` go unless a run is started with another pace (default `normal`). */
  pace?: Pace;
};

/** Marks a value made by `defineAutomation`; a symbol from the global registry so any copy of baton knows it. */
export const AUTOMATION = Symbol.for("baton.automation");

declare const types: unique symbol;

export type Automation<
  N extends string = string,
  IS extends AnySchema = AnySchema,
  SS extends AnySchema = AnySchema,
  T = unknown,
  R = unknown,
> = Readonly<AutomationDefinition<N, IS, SS, T, R>> & {
  readonly [AUTOMATION]: 1;
  /** Types only (never set): what `InputOf` and `ResultOf` read. */
  readonly [types]?: { input: z.input<IS>; result: R };
};

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Defines an automation: named steps, each returning the next step's name. Step names are checked by the type
 * checker (from `steps`); `input` and `state` are typed from their schemas.
 */
export function defineAutomation<
  const N extends string,
  IS extends AnySchema,
  SS extends AnySchema = z.ZodObject<Record<never, never>>,
  T = undefined,
  R = undefined,
>(definition: AutomationDefinition<N, IS, SS, T, R>): Automation<N, IS, SS, T, R> {
  if (!NAME.test(definition.name)) throw new Error(`automation name "${definition.name}": use lowercase letters, digits and dashes`);
  if (!Object.hasOwn(definition.steps, definition.start)) throw new Error(`start step "${definition.start}" is not in steps`);
  for (const action of Object.keys(definition.actions ?? {}))
    if (!NAME.test(action)) throw new Error(`action name "${action}": use lowercase letters, digits and dashes`);
  for (const [name, screen] of Object.entries(definition.screens ?? {})) {
    if (!NAME.test(name)) throw new Error(`screen name "${name}": use lowercase letters, digits and dashes`);
    if ((screen.close === undefined) === (screen.handover === undefined))
      throw new Error(`screen "${name}" needs either close or handover (not both)`);
    if (screen.until && screen.handover === undefined) throw new Error(`screen "${name}": until goes with handover`);
  }
  const retryAfter = definition.network ? definition.network.retryAfter : undefined;
  if (retryAfter?.some((d) => !(Number.isFinite(d) && d >= 0)))
    throw new Error("network.retryAfter takes durations, e.g. [seconds(30), minutes(2)]");
  if (definition.restartLimit !== undefined && !(Number.isInteger(definition.restartLimit) && definition.restartLimit >= 0))
    throw new Error("restartLimit must be a whole number ≥ 0");
  return Object.freeze({ ...definition, [AUTOMATION]: 1 as const });
}

export function isAutomation(value: unknown): value is Automation {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[AUTOMATION] === 1;
}

/** Any automation, seen from a script: its name and its types (what `startRun` needs). */
export type AutomationRef = { readonly name: string; readonly [types]?: { input: unknown; result: unknown } };

/** The input a run of `A` takes (before defaults apply), for scripts that start runs. */
export type InputOf<A extends { readonly [types]?: { input: unknown } }> = NonNullable<A[typeof types]>["input"];
/** What a finished run of `A` hands back. */
export type ResultOf<A extends { readonly [types]?: { result: unknown } }> = NonNullable<A[typeof types]>["result"];

/**
 * Marks an input value (a text, a number or a whole object) as sensitive: baton stores it encrypted, never shows it
 * again and takes it out of the run's log. `z.object({ password: sensitive(z.string()) })`.
 */
export function sensitive<S extends AnySchema>(schema: S): S {
  return schema.meta({ sensitive: true }) as S;
}
