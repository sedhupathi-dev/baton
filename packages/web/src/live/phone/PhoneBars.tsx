import type { LiveControl, LiveDownload, Tab, ViewerMessage } from "@baton/shared";
import { type ReactNode, useRef, useState } from "react";
import { ErrorBox } from "../../components/ErrorBox.tsx";
import { Icon } from "../../components/Icon.tsx";
import { Menu, type MenuItem } from "../../components/Menu.tsx";
import { Modal } from "../../components/Modal.tsx";
import { time } from "../../format.ts";
import { AddressField, type PageLoad } from "../BrowserBar.tsx";
import type { RunActions } from "./useRunActions.ts";
import { useSecondsUntil } from "./useSecondsUntil.ts";

/** What the page around the live view puts into the phone's bars. */
export type PhoneFrame = {
  title: string;
  /** The claim the page holds, where it keeps one itself. */
  claim?: string | undefined;
  /** A link's page: why the run waits and until when the link lasts, behind the title. */
  info?: { reason: string | null; until: string } | undefined;
  back?: (() => void) | undefined;
  backLabel?: string | undefined;
  onGoToRun?: ((run: string) => void) | undefined;
  onCloseBrowser?: (() => void) | undefined;
  onLeave?: (() => void) | undefined;
  error?: unknown;
};

export type BrowserProps = {
  tabs: Tab[];
  page: PageLoad;
  send: (m: ViewerMessage) => void;
  disabled: boolean;
  limited: boolean;
  elsewhere: boolean;
  downloads: LiveDownload[];
  onDownloads: () => void;
  onCopy: () => void;
  onScroll: (dy: number) => void;
  onRightClick: (() => void) | null;
  onFullscreen: () => void;
  fullscreen: boolean;
};

const SCROLL_PX = 360;

function browserItems(p: BrowserProps): MenuItem[] {
  return [
    ...(p.disabled
      ? []
      : [
          { label: "Forward", onSelect: () => p.send({ type: "history", action: "forward" }) },
          { label: "Copy selected text", onSelect: p.onCopy },
        ]),
    ...(p.downloads.length ? [{ label: `Downloads (${p.downloads.length})`, onSelect: p.onDownloads }] : []),
    ...(p.disabled
      ? []
      : [
          { label: "Scroll up", onSelect: () => p.onScroll(-SCROLL_PX) },
          { label: "Scroll down", onSelect: () => p.onScroll(SCROLL_PX) },
          ...(p.onRightClick ? [{ label: "Right-click at last tap", onSelect: p.onRightClick }] : []),
        ]),
    ...(document.fullscreenEnabled ? [{ label: p.fullscreen ? "Exit full screen" : "Full screen", onSelect: p.onFullscreen }] : []),
  ];
}

/** Whether there is anything to do with tabs: several of them, or a new one to open. */
const hasTabs = (p: BrowserProps) => p.tabs.length > 1 || !p.limited;

/** Back, reload, the address and (with several) the tabs. */
function Navigation({ p, extra }: { p: BrowserProps; extra: boolean }) {
  const address = useRef<HTMLInputElement>(null);
  const [tabsOpen, setTabsOpen] = useState(false);
  const active = p.tabs.find((t) => t.active);
  return (
    <>
      <button
        type="button"
        className="icon-btn"
        aria-label="Back"
        disabled={p.disabled}
        onClick={() => p.send({ type: "history", action: "back" })}
      >
        <Icon name="back" size={18} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={p.page.loading ? "Stop loading" : "Reload"}
        disabled={p.disabled}
        onClick={() => p.send({ type: "history", action: p.page.loading ? "stop" : "reload" })}
      >
        <Icon name={p.page.loading ? "cross" : "reload"} size={17} />
      </button>
      <AddressField
        key={active?.id}
        url={active?.url ?? ""}
        page={p.page}
        disabled={p.disabled}
        inputRef={address}
        onGo={(url) => p.send({ type: "navigate", url })}
      />
      {extra && hasTabs(p) && (
        <button type="button" className="icon-btn tabs-btn" aria-label={`Tabs, ${p.tabs.length} open`} onClick={() => setTabsOpen(true)}>
          <span className="tab-count num">{p.tabs.length}</span>
        </button>
      )}
      {tabsOpen && <TabSheet p={p} onClose={() => setTabsOpen(false)} />}
    </>
  );
}

function TabSheet({ p, onClose }: { p: BrowserProps; onClose: () => void }) {
  return (
    <div className="phone-sheet">
      <Modal title="Tabs" onClose={onClose}>
        {p.tabs.map((t) => (
          <div className="sheet-row" key={t.id}>
            <button
              type="button"
              className={`btn ${t.active ? "primary" : ""}`}
              aria-current={t.active}
              disabled={p.disabled && !p.elsewhere && !t.active}
              onClick={() => {
                p.send({ type: "tab", action: "activate", id: t.id });
                onClose();
              }}
            >
              <span className="tab-title">{t.url === "about:blank" ? "New tab" : t.title || t.url}</span>
            </button>
            {p.tabs.length > 1 && !p.disabled && !(p.limited && t.own) && (
              <button
                type="button"
                className="icon-btn"
                aria-label={`Close ${t.title || "tab"}`}
                onClick={() => p.send({ type: "tab", action: "close", id: t.id })}
              >
                <Icon name="cross" size={14} />
              </button>
            )}
          </div>
        ))}
        {!p.disabled && !p.limited && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              p.send({ type: "tab", action: "new" });
              onClose();
            }}
          >
            New tab
          </button>
        )}
      </Modal>
    </div>
  );
}

function RunMenu({ frame, actions, you, extra }: { frame: PhoneFrame; actions: RunActions; you: boolean; extra: MenuItem[] }) {
  const [choosing, setChoosing] = useState(false);
  const { run, atEnd } = actions;
  const mine = you && run !== null;
  const items: MenuItem[] = [
    ...(mine && !atEnd && actions.keeps ? [{ label: "Resume at…", onSelect: () => setChoosing(true) }] : []),
    ...(mine
      ? [
          { label: "Release", onSelect: () => actions.release.mutate({ id: run }) },
          { label: "Park", onSelect: () => actions.park.mutate(run) },
        ]
      : []),
    ...extra,
    ...(run && frame.onGoToRun ? [{ label: "Go to run", onSelect: () => frame.onGoToRun?.(run) }] : []),
    ...(frame.onCloseBrowser ? [{ label: "Close browser", onSelect: frame.onCloseBrowser }] : []),
    ...(frame.onLeave ? [{ label: "Leave", danger: true, onSelect: frame.onLeave }] : []),
  ];
  return (
    <>
      {items.length > 0 && (
        <Menu className="icon-btn" label="Run actions" items={items}>
          <Icon name="more" size={18} />
        </Menu>
      )}
      {choosing && run && (
        <div className="phone-sheet">
          <Modal title="Resume at" onClose={() => setChoosing(false)}>
            {[{ name: "" }, ...actions.steps].map((s) => (
              <button
                key={s.name}
                type="button"
                className="btn"
                onClick={() => {
                  setChoosing(false);
                  actions.resume.mutate({ id: run, from: s.name || undefined, atEnd: false });
                }}
              >
                {s.name || "where it stopped"}
              </button>
            ))}
          </Modal>
        </div>
      )}
    </>
  );
}

function ResumeButton({ actions, you }: { actions: RunActions; you: boolean }) {
  const { run, atEnd } = actions;
  if (!you || !run) return null;
  return (
    <button
      type="button"
      className="btn primary"
      disabled={actions.pending !== null}
      onClick={() => actions.resume.mutate({ id: run, atEnd })}
    >
      {atEnd ? "Finish" : "Resume"}
    </button>
  );
}

function Title({ frame, you }: { frame: PhoneFrame; you: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="phone-title">
      {frame.back ? (
        <>
          <button type="button" className="icon-btn" aria-label={frame.backLabel ?? "Back to the page"} onClick={frame.back}>
            <Icon name="back" size={18} />
          </button>
          <b>{frame.title}</b>
        </>
      ) : (
        <button type="button" className="btn ghost about" onClick={() => setOpen(true)}>
          <span className={`live-dot-mark ${you ? "ok" : "warn"}`} />
          <b>{frame.title}</b>
        </button>
      )}
      {open && frame.info && (
        <Modal title={frame.title} onClose={() => setOpen(false)}>
          {frame.info.reason && <p style={{ margin: 0 }}>{frame.info.reason}</p>}
          <p className="muted small" style={{ margin: 0 }}>
            For this run only, until {time(frame.info.until)}.
          </p>
        </Modal>
      )}
    </span>
  );
}

/** Above the picture: the run, resuming it, and the browser's own bar. Sideways on a phone, all of it in one row. */
export function PhoneTop({
  frame,
  actions,
  control,
  connecting,
  sideways,
  typing,
  keyboard,
  browser,
  tools,
}: {
  frame: PhoneFrame;
  actions: RunActions;
  control: LiveControl | null;
  connecting: boolean;
  sideways: boolean;
  typing: boolean;
  keyboard: boolean;
  browser: BrowserProps;
  /** Sideways only: what the bottom bar has in portrait. */
  tools: ReactNode;
}) {
  const you = control?.you === true && !browser.elsewhere;
  const pill = connecting ? "Connecting…" : you ? null : "Watching";
  const hidden = keyboard && typing;
  // Sideways there is no room for the tabs button: the one menu has it.
  const [tabsOpen, setTabsOpen] = useState(false);
  const menuExtra = sideways
    ? [...(hasTabs(browser) ? [{ label: "Tabs", onSelect: () => setTabsOpen(true) }] : []), ...browserItems(browser)]
    : [];
  const dot = browser.downloads.length > 0 && <span className="download-dot ok" />;
  return (
    <>
      {!(sideways && hidden) && (
        <div className={sideways ? "phone-top sideways" : "phone-top"}>
          <Title frame={frame} you={you} />
          {sideways && <Navigation p={browser} extra={false} />}
          {pill && <span className="pill">{pill}</span>}
          {sideways && tools}
          <ResumeButton actions={actions} you={you} />
          <RunMenu frame={frame} actions={actions} you={you} extra={menuExtra} />
        </div>
      )}
      {sideways && tabsOpen && <TabSheet p={browser} onClose={() => setTabsOpen(false)} />}
      <Strips frame={frame} actions={actions} control={control} />
      {!sideways && !hidden && (
        <div className="phone-browser">
          <Navigation p={browser} extra />
          <Menu className="icon-btn browser-menu" label="Browser actions" items={browserItems(browser)}>
            <Icon name="sliders" size={18} />
            {dot}
          </Menu>
        </div>
      )}
    </>
  );
}

/** Between the bars: solved and resuming by itself, what was just done, and what went wrong. */
function Strips({ frame, actions, control }: { frame: PhoneFrame; actions: RunActions; control: LiveControl | null }) {
  const seconds = useSecondsUntil(control?.resumesAt ?? null);
  const { run, done, pending } = actions;
  // Said until this run is yours again; the spare tab left in front afterwards is yours too, which changes nothing.
  const said = done && !(control?.you && control.run === done.run) ? done : null;
  return (
    <>
      {control?.you && control.resumesAt && run && (
        <div className="phone-strip ok">
          <span>
            <b>Solved.</b> Resumes in {seconds} s.
          </span>
          {actions.keeps && (
            <button type="button" className="btn" disabled={actions.keep.isPending} onClick={() => actions.keep.mutate(run)}>
              Keep control
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={pending !== null}
            onClick={() => actions.resume.mutate({ id: run, atEnd: actions.atEnd })}
          >
            Resume now
          </button>
        </div>
      )}
      {(pending || said) && (
        <div className="phone-strip ok" role="status">
          <span>{pending ?? said?.text}</span>
          {!pending && said && frame.onGoToRun && (
            <button type="button" className="btn" onClick={() => frame.onGoToRun?.(said.run)}>
              Back to run
            </button>
          )}
        </div>
      )}
      <ErrorBox error={actions.error ?? frame.error} />
    </>
  );
}

/** Below the picture while someone else drives: who does, and the ways to take control. */
export function WatchingBar({
  control,
  actions,
  elsewhere,
  onTakeFreeTabs,
}: {
  /** Null while another tab is in front: nothing is said of it then. */
  control: LiveControl | null;
  actions: RunActions;
  elsewhere: boolean;
  onTakeFreeTabs: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [confirmNow, setConfirmNow] = useState(false);
  const { request, take, run } = actions;
  const close = () => {
    setAsking(false);
    setConfirmNow(false);
  };
  let text: ReactNode;
  let action: ReactNode = null;
  if (elsewhere || !control) text = "Another tab is in front.";
  else if (request && run) {
    text = `Control passes to you ${request.when === "now" ? "now" : `after this ${request.when}`}…`;
    action = (
      <button
        type="button"
        className="btn"
        disabled={actions.release.isPending}
        onClick={() => actions.release.mutate({ id: run, cancel: true })}
      >
        Cancel
      </button>
    );
  } else {
    const { kind, name } = control.by;
    text =
      kind === "script" ? "The script is in control." : kind === "nobody" ? "Waiting for someone." : `${name ?? "Someone"} is in control.`;
    if (kind === "script" || kind === "nobody" || !control.run)
      action = (
        <button
          type="button"
          className="btn primary"
          disabled={take.isPending}
          onClick={() => {
            if (!control.run) onTakeFreeTabs();
            else if (kind === "script") setAsking(true);
            else take.mutate("step");
          }}
        >
          Take control
        </button>
      );
  }
  return (
    <div className="phone-bottom watching" role="status" aria-label="Who is in control">
      <span>{text}</span>
      {action}
      {asking && (
        <div className="phone-sheet">
          <Modal title="Take control" onClose={close}>
            {(["step", "item"] as const).map((when) => (
              <button
                key={when}
                type="button"
                className="btn"
                onClick={() => {
                  close();
                  take.mutate(when);
                }}
              >
                after this {when}
              </button>
            ))}
            <button
              type="button"
              className="btn danger"
              onClick={() => {
                if (!confirmNow) return setConfirmNow(true);
                close();
                take.mutate("now");
              }}
            >
              {confirmNow ? "Cut the step off and take control" : "now (cuts the step off)"}
            </button>
          </Modal>
        </div>
      )}
    </div>
  );
}
