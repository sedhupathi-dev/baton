import { z } from "zod";

/**
 * The live view's WebSocket messages (`/api/live/:profile`). JSON text messages in both directions; screencast
 * frames are binary messages holding one JPEG each. Coordinates are page CSS pixels of the screen size last sent.
 */

/** Bit flags, as in CDP: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const Modifiers = z.int().min(0).max(15);
export const MouseButton = z.enum(["none", "left", "middle", "right"]);

export const ViewerMessage = z.discriminatedUnion("type", [
  /** Read the active page's selected text for this viewer only. */
  z.strictObject({ type: z.literal("copy") }),
  z.strictObject({
    type: z.literal("mouse"),
    event: z.enum(["move", "down", "up"]),
    x: z.number(),
    y: z.number(),
    button: MouseButton,
    clicks: z.int().min(0).max(3),
    modifiers: Modifiers,
  }),
  z.strictObject({ type: z.literal("wheel"), x: z.number(), y: z.number(), dx: z.number(), dy: z.number(), modifiers: Modifiers }),
  z.strictObject({
    type: z.literal("key"),
    event: z.enum(["down", "up"]),
    /** `KeyboardEvent.key`, e.g. "a", "Enter", "ArrowDown". */
    key: z.string().min(1).max(32),
    /** `KeyboardEvent.code`, e.g. "KeyA". */
    code: z.string().max(32),
    modifiers: Modifiers,
  }),
  /** Text typed as one piece (paste, IME). */
  z.strictObject({ type: z.literal("paste"), text: z.string().max(100_000) }),
  z.strictObject({ type: z.literal("navigate"), url: z.string().min(1).max(8192) }),
  z.strictObject({ type: z.literal("history"), action: z.enum(["back", "forward", "reload", "stop"]) }),
  z.strictObject({ type: z.literal("tab"), action: z.enum(["activate", "close", "new"]), id: z.string().optional() }),
  z.strictObject({ type: z.literal("dialog"), accept: z.boolean(), promptText: z.string().max(10_000).optional() }),
  /** Files for the page's open file chooser; an empty list cancels. */
  z.strictObject({
    type: z.literal("files"),
    files: z.array(z.strictObject({ name: z.string().min(1).max(255), base64: z.string() })).max(20),
  }),
  /** Choose an option of the native `<select>` baton listed, by its index. */
  z.strictObject({ type: z.literal("select"), index: z.int().min(0) }),
  /** The claims this page holds (from `runs.claim`), so the live view knows which runs' tabs it may control. */
  z.strictObject({ type: z.literal("claims"), claims: z.array(z.string().min(1).max(100)).max(50) }),
  /** Take control of the tabs no run owns (manual browsing) from another viewer. */
  z.strictObject({ type: z.literal("takeControl") }),
]);
export type ViewerMessage = z.infer<typeof ViewerMessage>;

export const Tab = z.strictObject({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
  /** For a viewer who may only see one run's tabs: the run's own tab, which they can't close. */
  own: z.literal(true).optional(),
});
export type Tab = z.infer<typeof Tab>;

export const LiveControl = z.strictObject({
  you: z.boolean(),
  /** script: a run's script is driving the tab; person/agent: someone holds it; nobody: a run waits for someone. */
  by: z.strictObject({ kind: z.enum(["script", "person", "agent", "nobody"]), name: z.string().nullable() }),
  /** The run whose tab this is, if any. */
  run: z.string().nullable(),
  /** The run's `until` check passed: it resumes by itself at this time unless the person in control keeps it. */
  resumesAt: z.iso.datetime().nullable().optional(),
});
export type LiveControl = z.infer<typeof LiveControl>;

export const LiveDownload = z.strictObject({
  id: z.string().min(1),
  filename: z.string().min(1).max(255),
  receivedBytes: z.int().min(0),
  totalBytes: z.int().min(0).nullable(),
  state: z.enum(["in_progress", "completed", "failed", "cancelled"]),
  error: z.string().max(500).nullable().optional(),
  startedAt: z.iso.datetime(),
});
export type LiveDownload = z.infer<typeof LiveDownload>;
export const MAX_LIVE_DOWNLOADS = 1000;
export const MAX_LIVE_SELECTION_CHARS = 100_000;

export const LiveMessage = z.union([
  /** Size of the page the frames show, in CSS pixels. */
  z.strictObject({ type: z.literal("screen"), width: z.number(), height: z.number() }),
  z.strictObject({ type: z.literal("tabs"), tabs: z.array(Tab) }),
  /** How the page in the tab shown is loading. The tab's `url` is always the page in the picture. */
  z.strictObject({
    type: z.literal("page"),
    loading: z.boolean(),
    /** The address it's going to, until that page takes the old one's place (or doesn't). */
    goingTo: z.string().nullable(),
    /** The picture shows the browser's own error page, not the site at `url`. */
    failed: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("dialog"),
    dialog: z
      .strictObject({ kind: z.enum(["alert", "confirm", "prompt", "beforeunload"]), message: z.string(), defaultPrompt: z.string() })
      .nullable(),
  }),
  z.strictObject({ type: z.literal("fileChooser"), chooser: z.strictObject({ multiple: z.boolean() }).nullable() }),
  z.strictObject({
    type: z.literal("select"),
    select: z
      .strictObject({ options: z.array(z.strictObject({ label: z.string(), disabled: z.boolean() })), selected: z.int() })
      .nullable(),
  }),
  z.strictObject({ type: z.literal("viewers"), count: z.int() }),
  /**
   * For a viewer who may only see some tabs (an operator): the tab in front isn't one of them. An empty picture
   * follows, and nothing about that tab.
   */
  z.strictObject({ type: z.literal("elsewhere"), message: z.string() }),
  z.strictObject({ type: z.literal("downloads"), downloads: z.array(LiveDownload).max(MAX_LIVE_DOWNLOADS) }),
  z.union([
    z.strictObject({
      type: z.literal("selection"),
      text: z.string().max(MAX_LIVE_SELECTION_CHARS),
      truncated: z.boolean(),
    }),
    z.strictObject({ type: z.literal("selection"), failed: z.literal(true) }),
  ]),
  /** Who controls the tab being shown, and whether that's this viewer (only then is input passed on). */
  z.strictObject({ type: z.literal("control"), control: LiveControl }),
  z.strictObject({ type: z.literal("error"), message: z.string() }),
  z.strictObject({ type: z.literal("closed"), reason: z.string() }),
]);
export type LiveMessage = z.infer<typeof LiveMessage>;

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
