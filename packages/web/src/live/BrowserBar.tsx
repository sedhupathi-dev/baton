import type { LiveDownload, LiveMessage, Tab, ViewerMessage } from "@baton/shared";
import { type RefObject, useEffect, useRef, useState } from "react";
import { CopyButton } from "../components/Copy.tsx";
import { Icon } from "../components/Icon.tsx";
import { showAddress } from "./address.ts";

/** How the page in the tab shown is loading. */
export type PageLoad = Omit<Extract<LiveMessage, { type: "page" }>, "type">;

/**
 * Baton's version of the browser's own bar, which the frames can't show: tabs, back/forward/reload, the address,
 * and full screen. While someone else is in control everything but full screen is off (the server refuses it anyway).
 */
export function BrowserBar({
  tabs,
  page,
  send,
  disabled,
  fullscreen,
  copyDisabled = false,
  onFullscreen,
  onCopy = () => {},
  copyBusy = false,
  copyCopied = false,
  downloads = [],
  downloadsOpen = false,
  onDownloads = () => {},
  seenDownloads = new Set(),
  limited = false,
  elsewhere = false,
}: {
  tabs: Tab[];
  page: PageLoad;
  send: (m: ViewerMessage) => void;
  disabled: boolean;
  fullscreen: boolean;
  copyDisabled?: boolean;
  onFullscreen: () => void;
  onCopy?: () => void;
  copyBusy?: boolean;
  copyCopied?: boolean;
  downloads?: LiveDownload[];
  downloadsOpen?: boolean;
  onDownloads?: () => void;
  seenDownloads?: Set<string>;
  /** An operator's view: no new tabs, and the run's own tab stays. */
  limited?: boolean;
  /** The tab in front isn't this viewer's: theirs can be brought back. */
  elsewhere?: boolean;
}) {
  const active = tabs.find((t) => t.active);
  const activeDownloads = downloads.filter((d) => d.state === "in_progress").length;
  const unseenFailed = downloads.some((d) => d.state === "failed" && !seenDownloads.has(d.id));
  const unseenCompleted = downloads.some((d) => d.state === "completed" && !seenDownloads.has(d.id));
  // After "+", the address field takes the focus (all selected) as soon as the new tab shows up, as in a browser.
  const address = useRef<HTMLInputElement>(null);
  const tabsBeforeNew = useRef<Set<string> | null>(null);
  useEffect(() => {
    const before = tabsBeforeNew.current;
    if (!before || !tabs.some((t) => t.active && !before.has(t.id))) return;
    tabsBeforeNew.current = null;
    address.current?.focus();
    // The new tab's address lands in the field in the same moment; select once it has.
    requestAnimationFrame(() => address.current?.select());
  }, [tabs]);
  return (
    <div className="live-bar">
      <div className="tabs" role="tablist" aria-label="Browser tabs">
        {tabs.map((t) => (
          <span key={t.id} className="tab-item">
            <button
              type="button"
              className="tab"
              role="tab"
              aria-selected={t.active}
              title={`${t.title}\n${t.url}`}
              disabled={disabled && !elsewhere && !t.active}
              onClick={() => send({ type: "tab", action: "activate", id: t.id })}
            >
              {t.active && page.loading ? <Spinner /> : <Icon name="globe" size={13} />}
              <span className="tab-title">{tabTitle(t, t.active && page.loading)}</span>
            </button>
            {tabs.length > 1 && !disabled && !(limited && t.own) && (
              <button
                type="button"
                className="tab-close"
                aria-label={`Close ${t.title || "tab"}`}
                title="Close tab"
                onClick={() => send({ type: "tab", action: "close", id: t.id })}
              >
                <Icon name="cross" size={11} />
              </button>
            )}
          </span>
        ))}
        {!disabled && !limited && (
          <button
            type="button"
            className="icon-btn new-tab"
            aria-label="New tab"
            title="New tab"
            onClick={() => {
              tabsBeforeNew.current = new Set(tabs.map((t) => t.id));
              send({ type: "tab", action: "new" });
            }}
          >
            <Icon name="plus" size={14} />
          </button>
        )}
      </div>
      <div className="toolbar">
        <button
          type="button"
          className="icon-btn nav"
          aria-label="Back"
          title="Back"
          disabled={disabled}
          onClick={() => send({ type: "history", action: "back" })}
        >
          <Icon name="back" size={16} />
        </button>
        <button
          type="button"
          className="icon-btn nav"
          aria-label="Forward"
          title="Forward"
          disabled={disabled}
          onClick={() => send({ type: "history", action: "forward" })}
        >
          <Icon name="forward" size={16} />
        </button>
        <button
          type="button"
          className="icon-btn nav"
          aria-label={page.loading ? "Stop loading" : "Reload"}
          title={page.loading ? "Stop loading" : "Reload"}
          disabled={disabled}
          onClick={() => send({ type: "history", action: page.loading ? "stop" : "reload" })}
        >
          <Icon name={page.loading ? "cross" : "reload"} size={15} />
        </button>
        <AddressField
          key={active?.id}
          url={active?.url ?? ""}
          page={page}
          disabled={disabled}
          inputRef={address}
          onGo={(url) => send({ type: "navigate", url })}
        />
        <button
          type="button"
          className="icon-btn nav"
          aria-label="Copy selected text from page"
          aria-busy={copyBusy}
          title={disabled ? "Take control to copy text from the page" : "Copy selected text (Ctrl/Cmd+C)"}
          disabled={disabled || copyDisabled || copyBusy}
          onClick={onCopy}
        >
          <Icon name={copyCopied ? "check" : "clipboard"} size={15} />
        </button>
        {downloads.length > 0 && (
          <button
            type="button"
            className="icon-btn nav downloads-btn"
            aria-label={
              activeDownloads > 0
                ? `Downloads, ${activeDownloads} in progress`
                : `Downloads, ${downloads.length} ${downloads.length === 1 ? "file" : "files"}`
            }
            aria-expanded={downloadsOpen}
            aria-haspopup="dialog"
            aria-controls="live-downloads-panel"
            title="Downloads"
            onClick={onDownloads}
          >
            <Icon name="download" size={15} />
            {activeDownloads > 0 && <span className="download-count-badge num">{activeDownloads}</span>}
            {activeDownloads === 0 && unseenFailed && <span className="download-dot bad" />}
            {activeDownloads === 0 && !unseenFailed && unseenCompleted && <span className="download-dot ok" />}
          </button>
        )}
        <button
          type="button"
          className="icon-btn nav"
          aria-label={fullscreen ? "Exit full screen" : "Full screen"}
          title={fullscreen ? "Exit full screen (Esc held down)" : "Full screen"}
          onClick={onFullscreen}
        >
          <Icon name={fullscreen ? "minimize" : "maximize"} size={15} />
        </button>
        {page.loading && <span className="load-bar" aria-hidden="true" />}
      </div>
    </div>
  );
}

const Spinner = () => <span className="spinner" aria-hidden="true" />;

function tabTitle(t: Tab, loading: boolean): string {
  if (t.url === "about:blank") return loading ? "Loading…" : "New tab";
  return t.title || t.url || "New tab";
}

/** How long to wait for the browser to say it's going to an address typed here, before showing the old one again. */
const SENT_MS = 3000;

/**
 * The address field. At rest it shows the address the way browsers do (site stressed, https:// dropped, a lock or
 * "Not secure"); on focus it shows the whole address, selected, to type over. Typing is never overwritten by the
 * page moving on; Escape puts the page's address back; Enter goes.
 *
 * While a page loads it says "Loading" and where it's going, without a lock: the picture still shows the old page,
 * which must never look as if it belonged to the new site. Nor does the browser's own error page get a lock.
 */
export function AddressField({
  url,
  page,
  disabled,
  inputRef: input,
  onGo,
}: {
  url: string;
  page: PageLoad;
  disabled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onGo: (url: string) => void;
}) {
  const [text, setText] = useState(url);
  const [editing, setEditing] = useState(false);
  // What was typed here, until the browser says something about it.
  const [sent, setSent] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: any news about the page ends the wait
  useEffect(() => setSent(null), [page, url]);
  useEffect(() => {
    if (sent === null) return;
    const timer = setTimeout(() => setSent(null), SENT_MS);
    return () => clearTimeout(timer);
  }, [sent]);
  const goingTo = page.goingTo ?? sent;
  const loading = page.loading || goingTo !== null;
  const elsewhere = goingTo !== null && goingTo !== url;
  // A blank tab's field starts empty, ready for an address, as in a browser. While loading, a mistyped address can be corrected.
  const current = goingTo ?? url;
  const typed = current === "about:blank" ? "" : current;
  useEffect(() => {
    if (!editing) setText(typed);
  }, [typed, editing]);
  const shown = showAddress(elsewhere ? goingTo : url);
  const badge = loading ? "loading" : page.failed ? "other" : shown.kind;
  return (
    <form
      className={`omnibox${editing ? " editing" : ""}${disabled ? " disabled" : ""}${loading ? " loading" : ""}`}
      aria-busy={loading && !editing}
      onSubmit={(e) => {
        e.preventDefault();
        const go = text.trim();
        if (!go) return;
        onGo(go);
        setSent(go);
        setEditing(false);
        input.current?.blur();
      }}
    >
      <span className={`omnibox-badge ${badge}`} title={badge === "insecure" ? "This page isn't sent over https" : undefined}>
        {badge === "loading" && <Spinner />}
        {badge === "secure" && <Icon name="lock" size={13} />}
        {badge === "insecure" && (
          <>
            <Icon name="alert" size={13} />
            <span>Not secure</span>
          </>
        )}
        {badge === "other" && <Icon name="globe" size={13} />}
      </span>
      <span className="omnibox-field">
        <input
          ref={input}
          aria-label="Address"
          placeholder="Type an address"
          value={text}
          readOnly={disabled}
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => {
            setEditing(true);
            e.currentTarget.select();
          }}
          onBlur={() => setEditing(false)}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setText(typed);
              setEditing(false);
              e.currentTarget.blur();
            }
          }}
        />
        {!editing && (loading || typed) && (
          <span
            className="omnibox-shown"
            title={elsewhere && goingTo !== null ? `Currently showing ${url || "blank page"} — loading ${goingTo}` : undefined}
            aria-hidden="true"
          >
            {elsewhere && <span className="going">Loading&nbsp;</span>}
            {shown.host && <span className="host">{shown.host}</span>}
            <span className="rest">{shown.rest}</span>
          </span>
        )}
      </span>
      {url && url !== "about:blank" && <CopyButton text={url} label="Copy link" />}
      <LoadStatus url={url} loading={loading} pendingUrl={goingTo} />
    </form>
  );
}

/** Quick loads stay quiet: only one that takes this long is announced. */
const ANNOUNCE_MS = 400;

function siteName(address: string): string {
  return showAddress(address).host || address;
}

/** Tells screen reader users that a page is loading, and how that ended. */
function LoadStatus({ url, loading, pendingUrl }: { url: string; loading: boolean; pendingUrl: string | null }) {
  const [text, setText] = useState("");
  const announced = useRef(false);
  const previous = useRef({ loading: false, url });
  const startUrl = useRef(url);
  const arrived = useRef(false);
  useEffect(() => {
    const wasLoading = previous.current.loading;
    if (loading && !wasLoading) {
      startUrl.current = previous.current.url;
      arrived.current = false;
    }
    if (loading && pendingUrl === null) arrived.current = true;
    if (loading) {
      const going = pendingUrl ?? url;
      const timer = setTimeout(() => {
        announced.current = true;
        setText(`Loading ${siteName(going)}`);
      }, ANNOUNCE_MS);
      previous.current = { loading, url };
      return () => clearTimeout(timer);
    }
    if (wasLoading && announced.current) {
      announced.current = false;
      setText(url !== startUrl.current || arrived.current ? `Loaded ${siteName(url)}` : "Stopped loading");
    }
    previous.current = { loading, url };
  }, [loading, pendingUrl, url]);
  return (
    <span className="sr-only" role="status">
      {text}
    </span>
  );
}
