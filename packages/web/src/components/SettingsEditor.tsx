import type { ConcreteDisplayMode, DisplayInfo, DisplayMode, SettingSource } from "@baton/shared";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { errorText } from "../api.ts";

type SettingKind =
  | { type: "boolean" }
  | { type: "displayMode" }
  | { type: "enum"; options: readonly { value: string; label: string }[] }
  | { type: "number"; unit?: string }
  | { type: "nullableNumber"; unit?: string; emptyLabel: string }
  | { type: "nullableText"; placeholder: string }
  | { type: "lines"; placeholder: string }
  | { type: "text"; unit?: string; placeholder?: string; wide?: boolean };

const DISPLAY_MODE_LABELS: Record<ConcreteDisplayMode, string> = {
  xvfb: "Virtual screen",
  window: "Normal window",
  headless: "Headless",
};

const DISPLAY_MODE_OPTIONS: readonly { value: DisplayMode; label: string; description: string }[] = [
  { value: "auto", label: "Automatic", description: "Uses the best option for this machine." },
  { value: "xvfb", label: "Virtual screen", description: "Runs browsers in a hidden virtual display (Xvfb), without a desktop window." },
  { value: "window", label: "Normal window", description: "Opens real browser windows on this machine's desktop (X11 or Wayland)." },
  {
    value: "headless",
    label: "Headless",
    description: "Runs without any screen or window; live view still works. Some sites treat headless browsers differently.",
  },
];

function unavailableReason(mode: ConcreteDisplayMode): string | null {
  if (mode === "window") return "No desktop display found (DISPLAY / WAYLAND_DISPLAY not set).";
  if (mode === "xvfb") return "Xvfb isn't installed on this machine.";
  return null;
}

function unavailableCallout(resolved: ConcreteDisplayMode): string | null {
  if (resolved === "window") {
    return "New browsers won't open in Normal window until a desktop session is available. Choose Virtual screen or Headless instead, or run Baton inside a desktop session.";
  }
  if (resolved === "xvfb") {
    return "New browsers won't open in Virtual screen until Xvfb is installed. Install Xvfb, or choose Headless or Normal window.";
  }
  return null;
}

type SettingMeta = {
  label: string;
  help: string;
  group: "browsers" | "runs" | "system";
  kind: SettingKind;
};

export const SETTING_META: Record<string, SettingMeta> = {
  maxBrowsers: {
    label: "Max open browsers",
    help: "Most browsers open at once. Runs only start below this limit.",
    group: "browsers",
    kind: { type: "number", unit: "browsers" },
  },
  displayMode: {
    label: "Display mode",
    help: "Where newly opened browsers draw.",
    group: "browsers",
    kind: { type: "displayMode" },
  },
  windowSize: {
    label: "Window size",
    help: "Browser viewport dimensions as width,height.",
    group: "browsers",
    kind: { type: "text", unit: "px", placeholder: "1920,1080" },
  },
  idleCloseMin: {
    label: "Idle browser timeout",
    help: "Minutes a browser stays open once nothing holds it (0 closes immediately).",
    group: "browsers",
    kind: { type: "number", unit: "min" },
  },
  manualIdleMin: {
    label: "Manual session timeout",
    help: "Minutes a browser opened by hand stays open without activity.",
    group: "browsers",
    kind: { type: "number", unit: "min" },
  },
  browserExecutable: {
    label: "Browser executable",
    help: "Path to Chrome or Chromium. Leave blank to auto-detect on PATH.",
    group: "browsers",
    kind: { type: "nullableText", placeholder: "Auto-detect on PATH" },
  },
  proxy: {
    label: "Proxy",
    help: "Send the browser's traffic through this proxy. Setting or changing it needs a team licence.",
    group: "browsers",
    kind: { type: "text", placeholder: "http://proxy.example.com:8080" },
  },
  proxySecret: {
    label: "Proxy password",
    help: "Name of a secret holding name:password. Leave unset if the proxy asks for none (SOCKS5 can't use one).",
    group: "browsers",
    kind: { type: "text", placeholder: "proxy-login" },
  },
  proxyBypass: {
    label: "Reached without the proxy",
    help: "Hosts the browser connects to directly, one per line. localhost always is.",
    group: "browsers",
    kind: { type: "lines", placeholder: "app.example.com\n*.example.net" },
  },
  runsPerProfile: {
    label: "Runs per profile",
    help: "How many runs may share one browser profile at the same time.",
    group: "runs",
    kind: {
      type: "enum",
      options: [
        { value: "one-at-a-time", label: "One at a time" },
        { value: "one-per-site", label: "One per site" },
        { value: "unrestricted", label: "Unrestricted" },
      ],
    },
  },
  defaultPriority: {
    label: "Default priority",
    help: "Starting priority for new runs (-100 to 100; higher runs first).",
    group: "runs",
    kind: { type: "number" },
  },
  takeoverTimeoutMin: {
    label: "Takeover timeout",
    help: "Minutes a takeover waits before parking the run. Leave blank to wait indefinitely.",
    group: "runs",
    kind: { type: "nullableNumber", unit: "min", emptyLabel: "Never" },
  },
  redactSelectors: {
    label: "Cover in pictures",
    help: "CSS selectors, one per line, of what screenshots must not show. Added to those of the levels above.",
    group: "runs",
    kind: { type: "lines", placeholder: ".account-number" },
  },
  about: {
    label: "What it's for",
    help: "Tells AI agents when to use this profile, and when not to.",
    group: "runs",
    kind: { type: "text", placeholder: "General browsing, not signed in anywhere", wide: true },
  },
  agentAccess: {
    label: "AI agents may",
    help: "What agent tokens can do with this profile and its runs.",
    group: "runs",
    kind: {
      type: "enum",
      options: [
        { value: "full", label: "Use it freely" },
        { value: "fix", label: "Only fix waiting runs" },
        { value: "none", label: "Not see it" },
      ],
    },
  },
  claimIdleMin: {
    label: "Claim idle timeout",
    help: "Minutes an agent or CLI claim lasts without activity before releasing.",
    group: "runs",
    kind: { type: "number", unit: "min" },
  },
  linkMinutes: {
    label: "Takeover link lifetime",
    help: "Minutes a takeover link can be used for after it is made.",
    group: "runs",
    kind: { type: "number", unit: "min" },
  },
  linksWithoutSignIn: {
    label: "Takeover links without sign-in",
    help: "Whoever has a link can take over its run without an account, for at most 60 minutes. Keep off unless links stay private.",
    group: "system",
    kind: { type: "boolean" },
  },
  remoteApi: {
    label: "Remote API",
    help: "Accept token-authenticated API requests from other machines on the network.",
    group: "system",
    kind: { type: "boolean" },
  },
  remoteApiFromInternet: {
    label: "Remote API from the internet",
    help: "Also accept tokens from outside the local network, through a trusted proxy. Needs the Remote API.",
    group: "system",
    kind: { type: "boolean" },
  },
  mcpOverNetwork: {
    label: "MCP over the network",
    help: "Let agents use MCP at /api/mcp with an agent token. From other machines the Remote API settings apply too.",
    group: "system",
    kind: { type: "boolean" },
  },
  sessionIdleDays: {
    label: "Sign out when unused",
    help: "Days a signed-in browser may go unused (at most 7 from outside the local network).",
    group: "system",
    kind: { type: "number", unit: "days" },
  },
  sessionMaxDays: {
    label: "Sign in again after",
    help: "Days after which a browser has to sign in again (at most 30 from outside the local network).",
    group: "system",
    kind: { type: "number", unit: "days" },
  },
  agentUploadDir: {
    label: "Agents' upload folder",
    help: "Absolute folder path agents may upload files from. Leave blank to block agent uploads.",
    group: "system",
    kind: { type: "nullableText", placeholder: "Disabled (no uploads)" },
  },
  retentionDays: {
    label: "Data retention",
    help: "Days to keep run files, events, and trashed profiles (failed runs kept twice as long).",
    group: "system",
    kind: { type: "number", unit: "days" },
  },
  auditDays: {
    label: "Audit log retention",
    help: "Days to keep audit entries, at least 30.",
    group: "system",
    kind: { type: "number", unit: "days" },
  },
  orphanCloseMin: {
    label: "Watchdog orphan timeout",
    help: "Minutes without the server before the watchdog closes its browsers.",
    group: "system",
    kind: { type: "number", unit: "min" },
  },
};

const GROUPS: readonly { id: SettingMeta["group"]; title: string; subtitle: string }[] = [
  { id: "browsers", title: "Browsers", subtitle: "Capacity, viewport, and idle lifecycle" },
  { id: "runs", title: "Runs & takeover", subtitle: "Concurrency, priority, and handover timeouts" },
  { id: "system", title: "System & API", subtitle: "Retention, watchdog, and remote access" },
];

export type SettingRow = {
  key: string;
  value: unknown;
  source?: SettingSource;
  setHere: boolean;
  /** The value comes from a level the viewer may not read, so there's none to show. */
  unknown?: boolean;
  /** A list that adds up over the levels: what the levels above contribute (`value` is this level's own). */
  inherited?: string[] | undefined;
};

function toDraft(value: unknown, kind: SettingKind): string {
  if (value === null || value === undefined) return "";
  if (kind.type === "text" || kind.type === "nullableText") return String(value);
  return Array.isArray(value) ? value.join("\n") : String(value);
}

function parseValue(draft: string, kind: SettingKind): unknown {
  const trimmed = draft.trim();
  if (kind.type === "lines") {
    return trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }
  if (kind.type === "nullableNumber") {
    if (trimmed === "" || trimmed === "null") return null;
    const n = Number(trimmed);
    return Number.isNaN(n) ? trimmed : n;
  }
  if (kind.type === "number") {
    if (trimmed === "") return "";
    const n = Number(trimmed);
    return Number.isNaN(n) ? trimmed : n;
  }
  if (kind.type === "nullableText") {
    return trimmed === "" || trimmed === "null" ? null : trimmed;
  }
  return trimmed;
}

/**
 * Direct-control settings editor. Groups settings into calm cards on the global Settings page (`grouped`),
 * or renders a single clean card for group/profile scoped overrides.
 */
export function SettingsEditor<S extends z.ZodObject>({
  rows,
  schema,
  onSet,
  onUnset,
  grouped = false,
  display,
  openBrowsers,
}: {
  rows: SettingRow[];
  schema: S;
  onSet: (values: z.output<S>, unset?: "proxySecret"[]) => Promise<unknown>;
  onUnset: (key: string) => Promise<unknown>;
  grouped?: boolean;
  display?: DisplayInfo | undefined;
  openBrowsers?: number | undefined;
}) {
  // The proxy's password that's stored at this level: a new address needs to be told what happens to it.
  const ownProxySecret = rows.find((r) => r.key === "proxySecret" && r.setHere)?.value;
  const proxySecret = typeof ownProxySecret === "string" ? ownProxySecret : undefined;

  if (!grouped) {
    return (
      <div className="settings-group">
        {rows.map((r) => (
          <SettingItem
            key={r.key}
            row={r}
            schema={schema}
            onSet={onSet}
            onUnset={onUnset}
            display={display}
            openBrowsers={openBrowsers}
            {...(r.key === "proxy" && proxySecret !== undefined ? { proxySecret } : {})}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="stack">
      {GROUPS.map((g) => {
        const items = rows.filter((r) => (SETTING_META[r.key]?.group ?? "system") === g.id);
        if (items.length === 0) return null;
        return (
          <section key={g.id} className="settings-group" aria-label={g.title}>
            <div className="settings-group-head">
              <h3 className="settings-group-title">{g.title}</h3>
              <span className="muted small">{g.subtitle}</span>
            </div>
            {items.map((r) => (
              <SettingItem
                key={r.key}
                row={r}
                schema={schema}
                onSet={onSet}
                onUnset={onUnset}
                display={display}
                openBrowsers={openBrowsers}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function SettingItem<S extends z.ZodObject>({
  row: r,
  schema,
  onSet,
  onUnset,
  display,
  openBrowsers,
  proxySecret,
}: {
  row: SettingRow;
  /** For the proxy: the secret whose password would go to a new address. */
  proxySecret?: string;
  schema: S;
  onSet: (values: z.output<S>, unset?: "proxySecret"[]) => Promise<unknown>;
  onUnset: (key: string) => Promise<unknown>;
  display?: DisplayInfo | undefined;
  openBrowsers?: number | undefined;
}) {
  const meta: SettingMeta = SETTING_META[r.key] ?? {
    label: r.key,
    help: "",
    group: "system",
    kind: { type: "text" },
  };
  const initialDraft = toDraft(r.value, meta.kind);
  const [draft, setDraft] = useState(initialDraft);
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // On the text, not the value: a list is a new array with every answer, which would undo what's being typed.
  useEffect(() => {
    setDraft(initialDraft);
    setPendingChoice(null);
    setError(null);
  }, [initialDraft]);

  const dirty = draft !== initialDraft;

  // Saving a new proxy address says what happens to the password, so it takes one of two buttons, never just Enter.
  const asksAboutPassword = proxySecret !== undefined;

  const commit = async (nextValue: unknown, password: "keep" | "remove" | "none" = "none") => {
    const parsed = schema.safeParse({ [r.key]: nextValue });
    if (!parsed.success) {
      setError(parsed.error.issues.map((i) => i.message).join("; "));
      return;
    }
    setBusy(true);
    setError(null);
    if (meta.kind.type === "displayMode") {
      setPendingChoice(String(nextValue));
      setAnnouncement("");
    }
    try {
      if (password === "keep") await onSet({ ...parsed.data, ...schema.parse({ proxySecret }) });
      else if (password === "remove") await onSet(parsed.data, ["proxySecret"]);
      else await onSet(parsed.data);
      if (meta.kind.type === "displayMode") setAnnouncement("Display mode saved");
    } catch (e) {
      setPendingChoice(null);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    setError(null);
    if (meta.kind.type === "displayMode") setAnnouncement("");
    try {
      await onUnset(r.key);
      if (meta.kind.type === "displayMode") setAnnouncement("Display mode saved");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const sourceLabel = r.source ?? (r.setHere ? "set here" : "default");

  if (meta.kind.type === "displayMode") {
    const activeMode = (pendingChoice ?? String(r.value)) as DisplayMode;
    const resolvedMode: ConcreteDisplayMode | null = display ? (activeMode === "auto" ? display.auto : activeMode) : null;
    const calloutText = resolvedMode && display && !display.available[resolvedMode] ? unavailableCallout(resolvedMode) : null;
    const openCount = openBrowsers ?? 0;

    return (
      <div className="setting-row setting-row-stacked" data-setting={r.key}>
        <div className="setting-row-head">
          <div className="setting-info">
            <div className="setting-title-line">
              <span className="setting-title">{meta.label}</span>
              <span className="setting-key">{r.key}</span>
              {r.setHere && <span className="pill open">{sourceLabel}</span>}
              {busy && <span className="muted small">Saving…</span>}
            </div>
            {meta.help && <span className="muted small">{meta.help}</span>}
          </div>
          {r.setHere && (
            <button type="button" className="btn small ghost" disabled={busy} onClick={() => void reset()}>
              Reset
            </button>
          )}
        </div>

        <fieldset className="setting-choices" aria-busy={busy}>
          <legend className="sr-only">{meta.label}</legend>
          {DISPLAY_MODE_OPTIONS.map((opt) => {
            const isSelected = activeMode === opt.value;
            const isUnavailable = opt.value !== "auto" && display !== undefined && !display.available[opt.value];
            const descId = `setting-${r.key}-${opt.value}-desc`;
            const unavailId = `setting-${r.key}-${opt.value}-unavail`;
            const unavailText = isUnavailable && opt.value !== "auto" ? unavailableReason(opt.value) : null;
            const descText =
              opt.value === "auto" && display ? `${opt.description} Currently: ${DISPLAY_MODE_LABELS[display.auto]}.` : opt.description;

            return (
              <label key={opt.value} className={`setting-choice${isSelected ? " selected" : ""}${isUnavailable ? " unavailable" : ""}`}>
                <input
                  type="radio"
                  name={r.key}
                  value={opt.value}
                  checked={isSelected}
                  aria-describedby={unavailText ? `${descId} ${unavailId}` : descId}
                  onChange={() => {
                    if (busy || opt.value === r.value) return;
                    void commit(opt.value);
                  }}
                />
                <span className="setting-choice-body">
                  <span className="setting-choice-head">
                    <span className="setting-choice-label">{opt.label}</span>
                    {isUnavailable && <span className="pill warn">Unavailable</span>}
                  </span>
                  <span id={descId} className="muted small">
                    {descText}
                  </span>
                  {unavailText && (
                    <span id={unavailId} className="muted small">
                      {unavailText}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>

        {calloutText && (
          <div className="callout warn" role="status">
            {calloutText}
          </div>
        )}

        <p className="muted small setting-note">
          Applies to browsers opened from now on.
          {openCount === 1 && (
            <>
              {" "}
              <span className="num">1</span> open browser keeps its current mode until reopened.
            </>
          )}
          {openCount > 1 && (
            <>
              {" "}
              <span className="num">{openCount}</span> open browsers keep their current mode until reopened.
            </>
          )}
        </p>

        {error && (
          <span className="setting-error" role="alert">
            {error}
          </span>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {announcement}
        </span>
      </div>
    );
  }

  return (
    <div className="setting-row" data-setting={r.key}>
      <div className="setting-info">
        <div className="setting-title-line">
          <span className="setting-title">{meta.label}</span>
          <span className="setting-key">{r.key}</span>
          {r.setHere ? (
            <span className="pill open">{sourceLabel}</span>
          ) : (
            r.source && r.source !== "default" && <span className="pill">{sourceLabel}</span>
          )}
        </div>
        {meta.help && <span className="muted small">{meta.help}</span>}
        {r.unknown && <span className="muted small">Taken from the global settings, which an admin sets.</span>}
        {r.inherited && r.inherited.length > 0 && <span className="muted small">Also from above: {r.inherited.join(", ")}</span>}
      </div>

      <div className="setting-control-col">
        <div className="setting-control-row">
          {meta.kind.type === "boolean" && r.unknown && (
            <fieldset className="segmented" aria-label={meta.label}>
              {[true, false].map((on) => (
                <button key={String(on)} type="button" aria-pressed={false} disabled={busy} onClick={() => void commit(on)}>
                  {on ? "On" : "Off"}
                </button>
              ))}
            </fieldset>
          )}

          {meta.kind.type === "boolean" && !r.unknown && (
            <button
              type="button"
              role="switch"
              aria-label={meta.label}
              aria-checked={Boolean(r.value)}
              className="switch"
              disabled={busy}
              onClick={() => void commit(!r.value)}
            >
              <span className="switch-thumb" aria-hidden="true" />
            </button>
          )}

          {meta.kind.type === "enum" && (
            <fieldset className="segmented" aria-label={meta.label}>
              {meta.kind.options.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={r.value === opt.value}
                  disabled={busy}
                  onClick={() => {
                    if (r.value !== opt.value) void commit(opt.value);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </fieldset>
          )}

          {meta.kind.type === "lines" && (
            <form
              className="setting-control-row"
              onSubmit={(e) => {
                e.preventDefault();
                void commit(parseValue(draft, meta.kind));
              }}
            >
              <textarea
                aria-label={meta.label}
                className="wide-input"
                rows={3}
                spellCheck={false}
                placeholder={r.unknown ? "From the global settings" : meta.kind.placeholder}
                value={draft}
                disabled={busy}
                onChange={(e) => {
                  setDraft(e.target.value);
                  if (error) setError(null);
                }}
              />
              {dirty && (
                <>
                  <button type="submit" className="btn small primary" disabled={busy}>
                    {busy ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="btn small ghost" disabled={busy} onClick={() => setDraft(initialDraft)}>
                    Cancel
                  </button>
                </>
              )}
            </form>
          )}

          {(meta.kind.type === "number" ||
            meta.kind.type === "nullableNumber" ||
            meta.kind.type === "text" ||
            meta.kind.type === "nullableText") && (
            <form
              className="setting-control-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!asksAboutPassword) void commit(parseValue(draft, meta.kind));
              }}
            >
              <div className="setting-input-wrap">
                <input
                  aria-label={meta.label}
                  className={
                    meta.kind.type === "nullableText" || (meta.kind.type === "text" && meta.kind.wide)
                      ? "wide-input"
                      : meta.kind.type === "number" || meta.kind.type === "nullableNumber"
                        ? "num-input"
                        : undefined
                  }
                  inputMode={meta.kind.type === "number" || meta.kind.type === "nullableNumber" ? "numeric" : undefined}
                  placeholder={
                    r.unknown
                      ? "Global"
                      : meta.kind.type === "nullableNumber"
                        ? meta.kind.emptyLabel
                        : meta.kind.type === "nullableText" || meta.kind.type === "text"
                          ? meta.kind.placeholder
                          : undefined
                  }
                  value={draft}
                  disabled={busy}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setDraft(initialDraft);
                      setError(null);
                      e.currentTarget.blur();
                    }
                  }}
                />
                {"unit" in meta.kind && meta.kind.unit && <span className="setting-unit">{meta.kind.unit}</span>}
              </div>
              {dirty && (
                <>
                  {asksAboutPassword ? (
                    <>
                      <button
                        type="button"
                        className="btn small primary"
                        disabled={busy}
                        onClick={() => void commit(parseValue(draft, meta.kind), "keep")}
                      >
                        Save, send the password there
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        disabled={busy}
                        onClick={() => void commit(parseValue(draft, meta.kind), "remove")}
                      >
                        Save without password
                      </button>
                    </>
                  ) : (
                    <button type="submit" className="btn small primary" disabled={busy}>
                      {busy ? "Saving…" : "Save"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={busy}
                    onClick={() => {
                      setDraft(initialDraft);
                      setError(null);
                    }}
                  >
                    Cancel
                  </button>
                </>
              )}
            </form>
          )}

          {r.setHere && !dirty && (
            <button type="button" className="btn small ghost" disabled={busy} onClick={() => void reset()}>
              Reset
            </button>
          )}
        </div>

        {dirty && asksAboutPassword && (
          <span className="muted small">The password in the secret {proxySecret} is stored for the proxy at the old address.</span>
        )}
        {error && (
          <span className="setting-error" role="alert">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}
