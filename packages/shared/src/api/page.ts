import { z } from "zod";
import { SecretName } from "./secrets.ts";

/**
 * Which element a page command acts on, the way Playwright finds it: by role and accessible name, by label, by
 * visible text, by CSS selector, or by a `ref` from `snapshot`. `nth` picks one of several matches (0-based; not
 * allowed with `ref`).
 */
export const Target = z
  .strictObject({
    /** An ARIA role. Letters only: Playwright puts it into a selector as it is. */
    role: z
      .string()
      .regex(/^[a-z]+$/i, "a role is one word, such as button")
      .optional(),
    name: z.string().optional(),
    label: z.string().optional(),
    text: z.string().optional(),
    selector: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    exact: z.boolean().optional(),
    nth: z.int().min(0).optional(),
  })
  .refine((t) => [t.role, t.label, t.text, t.selector, t.ref].filter((x) => x !== undefined).length === 1, {
    message: "give exactly one of role (with name), label, text, selector or ref",
  })
  .refine((t) => t.ref === undefined || t.nth === undefined, {
    message: "nth cannot be used with ref (a ref already names one element)",
  });
export type Target = z.infer<typeof Target>;

export const SnapshotView = z.enum(["full", "usable"]);
export type SnapshotView = z.infer<typeof SnapshotView>;

const batchItemVariants = [
  /** The page as an accessibility tree: roles, names, values, and element refs. Small, and readable by agents. */
  z.strictObject({
    kind: z.literal("snapshot"),
    view: SnapshotView.optional(),
    changes: z.boolean().optional(),
    within: z.string().min(1).optional(),
  }),
  /** A picture of the tab, saved in the run's folder. */
  z.strictObject({ kind: z.literal("screenshot"), fullPage: z.boolean().optional(), maxBytes: z.int().min(10_000).optional() }),
  z.strictObject({ kind: z.literal("click"), target: Target }),
  z.strictObject({ kind: z.literal("fill"), target: Target, value: z.string() }),
  /** Types a stored secret into a password field on one of its allowed sites, without exposing the value. */
  z.strictObject({ kind: z.literal("fillSecret"), target: Target, secret: SecretName }),
  z.strictObject({ kind: z.literal("select"), target: Target, option: z.string() }),
  z.strictObject({ kind: z.literal("press"), key: z.string().min(1), target: Target.optional() }),
  z.strictObject({ kind: z.literal("goto"), url: z.string().min(1) }),
  /** Files on the baton machine, given to a file input. */
  z.strictObject({ kind: z.literal("upload"), target: Target, files: z.array(z.string().min(1)).min(1) }),
] as const;

/** Page commands allowed inside a `batch` (no `eval`, `action` or nested `batch`). */
export const BatchItemCommand = z.discriminatedUnion("kind", batchItemVariants);
export type BatchItemCommand = z.infer<typeof BatchItemCommand>;

const singleVariants = [
  ...batchItemVariants,
  /** The body of an async function with `page` and `context` in scope; its return value comes back as JSON. */
  z.strictObject({ kind: z.literal("eval"), code: z.string().min(1).max(100_000) }),
  /** One of the automation's own `actions`. */
  z.strictObject({ kind: z.literal("action"), name: z.string().min(1) }),
] as const;

/** One non-batch page command (what the server sends over IPC to the kept page-tool process). */
export const SinglePageCommand = z.discriminatedUnion("kind", singleVariants);
export type SinglePageCommand = z.infer<typeof SinglePageCommand>;

/** What the controller of a waiting run can do in its tab. */
export const PageCommand = z.discriminatedUnion("kind", [
  ...singleVariants,
  /** Several commands in order, stopping at the first that fails. */
  z.strictObject({
    kind: z.literal("batch"),
    commands: z.array(BatchItemCommand).min(1).max(20),
  }),
]);
export type PageCommand = z.infer<typeof PageCommand>;

export const BatchOutcome = z.strictObject({
  /** How many commands in the batch completed before it finished or stopped on an error. */
  done: z.int().min(0),
  /** The first command that failed (0-based index), or null when every command succeeded. */
  failed: z.strictObject({ index: z.int().min(0), error: z.string() }).nullable(),
});
export type BatchOutcome = z.infer<typeof BatchOutcome>;

/** What a picture has covered: password fields, stored values, `redactSelectors` matches, whole frames. */
export const Covered = z.strictObject({ password: z.int(), values: z.int(), selectors: z.int(), frames: z.int() });
export type Covered = z.infer<typeof Covered>;

export const PageResult = z.strictObject({
  /** Where the tab is after the command. */
  url: z.string(),
  title: z.string(),
  /** snapshot: the page as text (for a batch, the text of the last snapshot in it). */
  text: z.string().nullable(),
  value: z.unknown().optional(),
  /** screenshot: the file in the run's folder, and its path on the baton machine. */
  file: z.strictObject({ name: z.string(), path: z.string() }).nullable(),
  /** screenshot: how many elements and frames were covered, and why. */
  covered: Covered.optional(),
  /** batch: how many commands succeeded and which one (if any) failed. */
  batch: BatchOutcome.optional(),
});
export type PageResult = z.infer<typeof PageResult>;
