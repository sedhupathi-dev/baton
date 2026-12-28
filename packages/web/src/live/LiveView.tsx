import { type LiveControl, type LiveDownload, LiveMessage, MAX_UPLOAD_BYTES, type Tab, type ViewerMessage } from "@baton/shared";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { allClaims } from "../claims.ts";
import { copyText } from "../components/Copy.tsx";
import { Icon } from "../components/Icon.tsx";
import { Modal } from "../components/Modal.tsx";
import { LiveAccessContext } from "./access.ts";
import { BrowserBar, type PageLoad } from "./BrowserBar.tsx";
import { ControlBar } from "./ControlBar.tsx";
import { DownloadsPanel, type DownloadToast, DownloadToastView } from "./Downloads.tsx";
import { buttonName, fileToBase64, isPasteShortcut, modifiers, type Size, toPage } from "./mapping.ts";
import { type BrowserProps, type PhoneFrame, PhoneTop, WatchingBar } from "./phone/PhoneBars.tsx";
import { TypingBar } from "./phone/TypingBar.tsx";
import { useRunActions } from "./phone/useRunActions.ts";
import { type DragMode, useTouch } from "./phone/useTouch.ts";
import { PHONE_QUERY, SIDEWAYS_QUERY, TOUCH_QUERY, useMedia, useVisualViewport } from "./phone/useViewport.ts";
import { useZoom } from "./phone/useZoom.ts";
import { ZoomButtons, ZoomPill, ZoomPills } from "./phone/ZoomControls.tsx";
import { zoomAnnouncement } from "./phone/zoom.ts";

type DialogState = Extract<LiveMessage, { type: "dialog" }>["dialog"];
type SelectState = Extract<LiveMessage, { type: "select" }>["select"];
type ConnectionState = "connecting" | "live" | "closed";
/** What is said of a connection that closed without a reason. */
const LOST = "the connection to baton closed";

/**
 * The browser in the page: frames drawn on a canvas, your mouse and keyboard sent to the browser, and baton's own
 * versions of the browser UI the frames can't show (tabs, address bar, dialogs, file picker, select popups).
 */
export function LiveView({
  profile,
  hold,
  limited = false,
  onClosed,
  frame: around,
}: {
  profile: string;
  hold?: string | undefined;
  /** An operator's view: only their run's tabs. The server refuses the rest; this leaves it out of what's offered. */
  limited?: boolean;
  onClosed?: (reason: string) => void;
  /** What the page around puts into the phone's bars. */
  frame?: PhoneFrame;
}) {
  const { linked } = useContext(LiveAccessContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const screen = useRef<Size | null>(null);
  const frames = useRef(0);
  const [state, setState] = useState<ConnectionState>("connecting");
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [page, setPage] = useState<PageLoad>({ loading: false, goingTo: null, failed: false });
  const [dialog, setDialog] = useState<DialogState>(null);
  const [promptText, setPromptText] = useState("");
  const [chooser, setChooser] = useState<{ multiple: boolean } | null>(null);
  const [select, setSelect] = useState<SelectState>(null);
  const [viewers, setViewers] = useState(1);
  const [fps, setFps] = useState(0);
  const [downloads, setDownloads] = useState<LiveDownload[]>([]);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [downloadToast, setDownloadToast] = useState<DownloadToast | null>(null);
  const [copyToast, setCopyToast] = useState<{ kind: "copied" | "empty"; truncated?: boolean; key: number } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyCopied, setCopyCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState<{ text: string; truncated: boolean; note: boolean } | null>(null);
  const manualText = useRef<HTMLTextAreaElement>(null);
  const copyPending = useRef(false);
  const copyShortcutDown = useRef(false);
  const copyWait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyBusyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [seenDownloads, setSeenDownloads] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [control, setControl] = useState<LiveControl | null>(null);
  // Why nothing is shown: the tab in front isn't one of this viewer's.
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  // The server ended the view; otherwise a closed connection was lost, and can be opened again.
  const [ended, setEnded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const watching = elsewhere !== null || (control !== null && !control.you);
  // Input handlers read this, so they never send while someone else is in control (the server refuses it anyway).
  const watchingRef = useRef(watching);
  watchingRef.current = watching;
  const downloadsBefore = useRef<LiveDownload[]>([]);
  // Kept in a ref so a new callback from the parent doesn't reconnect the socket.
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  useEffect(() => {
    if (!downloadToast || downloadsOpen) return;
    const ms = downloadToast.kind === "started" ? 3000 : downloadToast.kind === "completed" ? (watching ? 5000 : 6000) : 0;
    if (ms === 0) return;
    const timer = setTimeout(() => setDownloadToast(null), ms);
    return () => clearTimeout(timer);
  }, [downloadToast, downloadsOpen, watching]);
  useEffect(() => {
    if (!copyToast) return;
    const timer = setTimeout(() => setCopyToast(null), copyToast.kind === "copied" ? 2000 : 2500);
    return () => clearTimeout(timer);
  }, [copyToast]);

  const send = useCallback((m: ViewerMessage) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }, []);

  const clearCopyWait = useCallback(() => {
    if (copyWait.current) clearTimeout(copyWait.current);
    if (copyBusyTimer.current) clearTimeout(copyBusyTimer.current);
    copyWait.current = null;
    copyBusyTimer.current = null;
    copyPending.current = false;
    setCopyBusy(false);
  }, []);

  const showCopied = useCallback((truncated = false) => {
    setCopyToast({ kind: "copied", truncated, key: Date.now() });
    setCopyCopied(true);
    if (copyCopiedTimer.current) clearTimeout(copyCopiedTimer.current);
    copyCopiedTimer.current = setTimeout(() => {
      copyCopiedTimer.current = null;
      setCopyCopied(false);
    }, 1500);
  }, []);

  const requestCopy = useCallback(() => {
    const ws = socket.current;
    if (watchingRef.current || copyPending.current || ws?.readyState !== WebSocket.OPEN) return;
    copyPending.current = true;
    setCopyToast(null);
    ws.send(JSON.stringify({ type: "copy" } satisfies ViewerMessage));
    copyBusyTimer.current = setTimeout(() => setCopyBusy(true), 250);
    copyWait.current = setTimeout(() => {
      clearCopyWait();
      setError("Couldn't read selected text from the page.");
      copyWait.current = null;
    }, 3000);
  }, [clearCopyWait]);

  const closeManualCopy = useCallback(() => {
    setManualCopy(null);
    requestAnimationFrame(() => canvas.current?.focus());
  }, []);

  useEffect(() => {
    if (!manualCopy) return;
    setCopyToast(null);
    const area = manualText.current;
    area?.focus();
    area?.select();
  }, [manualCopy]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is why to connect again, not what is used
  useEffect(() => {
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const query = hold ? `?hold=${encodeURIComponent(hold)}` : linked ? "?link=1" : "";
    const ws = new WebSocket(`${proto}://${window.location.host}/api/live/${encodeURIComponent(profile)}${query}`);
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    setState("connecting");
    setClosedReason(null);
    setEnded(false);
    setControl(null);
    setElsewhere(null);
    setDialog(null);
    setChooser(null);
    setSelect(null);
    setError(null);
    let drawing = Promise.resolve();

    // "live" once the server has attached to the browser and sent its state, not merely when the socket opens.
    ws.onclose = (e) => {
      clearCopyWait();
      if (copyCopiedTimer.current) clearTimeout(copyCopiedTimer.current);
      copyCopiedTimer.current = null;
      setCopyCopied(false);
      setState("closed");
      setClosedReason((r) => r ?? (e.reason || LOST));
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        frames.current++;
        const blob = new Blob([e.data], { type: "image/jpeg" });
        // Draw frames in order; a frame that arrives while one is decoding waits its turn.
        drawing = drawing.then(async () => {
          const c = canvas.current;
          if (!c) return;
          const bitmap = await createImageBitmap(blob);
          if (c.width !== bitmap.width || c.height !== bitmap.height) {
            c.width = bitmap.width;
            c.height = bitmap.height;
          }
          c.getContext("2d")?.drawImage(bitmap, 0, 0);
          bitmap.close();
        });
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const parsed = LiveMessage.safeParse(json);
      if (!parsed.success) return;
      const m = parsed.data;
      switch (m.type) {
        case "elsewhere":
          setElsewhere(m.message);
          setControl(null);
          // An operator with only other tabs in front has no tab of their own to be told about first.
          setState((s) => (s === "connecting" ? "live" : s));
          return;
        case "screen":
          setElsewhere(null);
          screen.current = { width: m.width, height: m.height };
          return;
        case "tabs":
          setTabs(m.tabs);
          setState((s) => (s === "connecting" ? "live" : s));
          return;
        case "page":
          setPage({ loading: m.loading, goingTo: m.goingTo, failed: m.failed });
          return;
        case "dialog":
          setDialog(m.dialog);
          setPromptText(m.dialog?.defaultPrompt ?? "");
          return;
        case "fileChooser":
          setChooser(m.chooser);
          return;
        case "select":
          setSelect(m.select);
          return;
        case "viewers":
          setViewers(m.count);
          return;
        case "downloads": {
          const before = downloadsBefore.current;
          setDownloads(m.downloads);
          const latest = m.downloads.find((item) => !before.some((old) => old.id === item.id));
          const changed = latest
            ? latest
            : m.downloads.find((item) => {
                const old = before.find((x) => x.id === item.id);
                return old && old.state !== item.state;
              });
          if (changed) {
            const kind =
              changed.state === "in_progress"
                ? "started"
                : changed.state === "completed"
                  ? "completed"
                  : changed.state === "failed"
                    ? "failed"
                    : null;
            if (kind) setDownloadToast({ item: changed, kind });
          }
          downloadsBefore.current = m.downloads;
          return;
        }
        case "selection": {
          if (copyWait.current) clearTimeout(copyWait.current);
          if (copyBusyTimer.current) clearTimeout(copyBusyTimer.current);
          copyWait.current = null;
          copyBusyTimer.current = null;
          setCopyBusy(false);
          if (!copyPending.current) return;
          if ("failed" in m) {
            copyPending.current = false;
            return;
          }
          if (!m.text) {
            copyPending.current = false;
            setCopyToast({ kind: "empty", key: Date.now() });
            canvas.current?.focus();
            return;
          }
          void copyText(m.text).then((ok) => {
            if (!copyPending.current || socket.current !== ws || ws.readyState !== WebSocket.OPEN) return;
            copyPending.current = false;
            if (ok) {
              showCopied(m.truncated);
              canvas.current?.focus();
            } else {
              setCopyToast(null);
              setManualCopy({ text: m.text, truncated: m.truncated, note: false });
            }
          });
          return;
        }
        case "control":
          setElsewhere(null);
          setControl(m.control);
          return;
        case "error":
          setError(m.message);
          return;
        case "closed":
          clearCopyWait();
          setState("closed");
          setEnded(true);
          setClosedReason(m.reason);
          onClosedRef.current?.(m.reason);
          return;
      }
    };
    const counter = setInterval(() => {
      setFps(frames.current);
      frames.current = 0;
    }, 1000);
    // The claims this tab holds go to the server, so it knows which runs' tabs this viewer may control.
    const sendClaims = () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "claims", claims: allClaims() } satisfies ViewerMessage));
    };
    ws.onopen = sendClaims;
    const claimsTimer = setInterval(sendClaims, 3000);
    return () => {
      clearInterval(counter);
      clearInterval(claimsTimer);
      clearCopyWait();
      if (copyCopiedTimer.current) clearTimeout(copyCopiedTimer.current);
      if (copyCloseTimer.current) clearTimeout(copyCloseTimer.current);
      copyCopiedTimer.current = null;
      copyCloseTimer.current = null;
      setCopyCopied(false);
      ws.onopen = null;
      // Detach first: this socket's late events must not change the state of the next connection.
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
    };
  }, [profile, hold, linked, attempt, clearCopyWait, showCopied]);

  // ---- full screen: the whole frame (control bar, browser bar, picture) ----
  const frame = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const onChange = () => {
      const on = document.fullscreenElement === frame.current && frame.current !== null;
      setFullscreen(on);
      // Where the browser allows it, Escape then reaches the page; holding Escape still leaves full screen.
      const keyboard = (navigator as Navigator & { keyboard?: { lock?: (keys: string[]) => Promise<void>; unlock?: () => void } }).keyboard;
      if (on) void keyboard?.lock?.(["Escape"]).catch(() => {});
      else keyboard?.unlock?.();
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else
      void frame.current
        ?.requestFullscreen()
        .then(() => canvas.current?.focus())
        .catch(() => setError("This browser didn't allow full screen."));
  };

  // ---- phone and tablet: layout, zoom, fingers and typing ----
  const phone = useMedia(PHONE_QUERY);
  const sideways = useMedia(SIDEWAYS_QUERY) && phone;
  const touchScreen = useMedia(TOUCH_QUERY);
  const touchUi = phone || touchScreen;
  const viewport = useVisualViewport();
  const zoom = useZoom(canvas);
  const [dragMode, setDragMode] = useState<DragMode>("pan");
  const [typing, setTyping] = useState(false);
  const typingField = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const lastTap = useRef<{ x: number; y: number } | null>(null);
  const [tapped, setTapped] = useState(false);
  const rememberTap = (at: { x: number; y: number }) => {
    lastTap.current = at;
    setTapped(true);
  };
  const touch = useTouch({ canvas, screen, watching: watchingRef, send, zoom, mode: dragMode, onTap: rememberTap });
  const canType = state === "live" && control !== null && !watching && !dialog;
  const typingOpen = typing && canType;
  useEffect(() => {
    if (!canType) setTyping(false);
  }, [canType]);
  // A gesture under way ends with the control it was made with, or the connection.
  const cancelTouch = touch.cancel;
  useEffect(() => {
    if (watching || state !== "live") cancelTouch();
  }, [watching, state, cancelTouch]);
  const openTyping = () => {
    // The field must exist and take the focus within the tap, or a phone shows no keyboard.
    flushSync(() => setTyping(true));
    typingField.current?.focus();
  };
  // With the keyboard up there is less room: keep what was last tapped in the middle of it.
  const showSpot = zoom.show;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `zoom.size` is why to look again
  useEffect(() => {
    const at = lastTap.current;
    const s = screen.current;
    if (typingOpen && at && s) showSpot({ x: at.x / s.width, y: at.y / s.height });
  }, [typingOpen, zoom.size, showSpot]);
  const runActions = useRunActions({
    control,
    claim: around?.claim,
    enabled: phone,
    onClaimed: () => send({ type: "claims", claims: allClaims() }),
  });
  const middleOfPage = () => ({ x: (screen.current?.width ?? 0) / 2, y: (screen.current?.height ?? 0) / 2 });
  const rightClickLast = () => {
    const at = lastTap.current;
    if (watchingRef.current || !at) return;
    send({ type: "mouse", event: "down", ...at, button: "right", clicks: 1, modifiers: 0 });
    send({ type: "mouse", event: "up", ...at, button: "right", clicks: 1, modifiers: 0 });
  };

  // ---- input on the canvas ----
  const pagePoint = (e: { clientX: number; clientY: number }) => {
    const c = canvas.current;
    const s = screen.current;
    if (!c || !s) return null;
    return toPage(e.clientX, e.clientY, c.getBoundingClientRect(), s);
  };
  const lastMove = useRef(0);
  const onMouse = (event: "move" | "down" | "up") => (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (watchingRef.current) return;
    if (event === "move") {
      const now = performance.now();
      if (now - lastMove.current < 30) return; // about 30 moves a second is plenty
      lastMove.current = now;
    }
    if (event === "down") canvas.current?.focus();
    // The middle button pastes what was last selected in any tab: not passed on for an operator.
    if (limited && event !== "move" && e.button === 1) return e.preventDefault();
    const p = pagePoint(e);
    if (!p) return;
    e.preventDefault();
    if (event === "down") rememberTap(p);
    send({
      type: "mouse",
      event,
      x: p.x,
      y: p.y,
      button: event === "move" ? "none" : buttonName(e.button),
      clicks: event === "move" ? 0 : e.detail || 1,
      modifiers: modifiers(e),
    });
  };
  const onWheel = (e: WheelEvent) => {
    if (watchingRef.current) return;
    const p = pagePoint(e);
    if (!p) return;
    e.preventDefault();
    send({ type: "wheel", x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY, modifiers: modifiers(e) });
  };
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    // Registered by hand: React's wheel listener is passive, and the page must not scroll instead of the browser.
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  });
  const onKey = (event: "down" | "up") => (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (watchingRef.current) return;
    if (event === "up" && e.key.toLowerCase() === "c" && copyShortcutDown.current) {
      e.preventDefault();
      copyShortcutDown.current = false;
      return;
    }
    if (event === "down" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      copyShortcutDown.current = true;
      e.preventDefault();
      requestCopy();
      return;
    }
    // The paste event sends the text. An operator's other paste keys aren't passed on either, so they end up there too.
    if (isPasteShortcut(e) || (limited && (e.key === "Paste" || (e.shiftKey && e.key === "Insert")))) return;
    e.preventDefault();
    send({ type: "key", event, key: e.key, code: e.code, modifiers: modifiers(e) });
  };
  const onPaste = (e: React.ClipboardEvent<HTMLCanvasElement>) => {
    if (watchingRef.current) return;
    const text = e.clipboardData.getData("text/plain");
    if (text) send({ type: "paste", text });
    e.preventDefault();
  };

  const chooseFiles = async (list: FileList | null) => {
    // The server drops the connection over a message this big, so say it here.
    if ([...(list ?? [])].reduce((total, f) => total + f.size, 0) > MAX_UPLOAD_BYTES) {
      setError(`files over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB can't be uploaded through the live view`);
      return;
    }
    const files = await Promise.all([...(list ?? [])].map(async (f) => ({ name: f.name, base64: await fileToBase64(f) })));
    send({ type: "files", files });
  };

  const toggleDownloads = () => {
    setDownloadsOpen((open) => {
      const next = !open;
      if (next) {
        setDownloadToast(null);
        setSeenDownloads((old) => new Set([...old, ...downloads.filter((d) => d.state !== "in_progress").map((d) => d.id)]));
      }
      return next;
    });
  };
  const frameOfPage: PhoneFrame = around ?? { title: profile };
  const browserProps: BrowserProps = {
    tabs,
    page,
    send,
    disabled: watching || state !== "live",
    limited,
    elsewhere: elsewhere !== null,
    downloads,
    onDownloads: toggleDownloads,
    onCopy: requestCopy,
    onScroll: (dy) => {
      if (!watchingRef.current) send({ type: "wheel", ...middleOfPage(), dx: 0, dy, modifiers: 0 });
    },
    onRightClick: tapped ? rightClickLast : null,
    onFullscreen: toggleFullscreen,
    fullscreen,
  };
  const typeButton = canType && (
    <button type="button" className="btn type-btn" aria-label="Open keyboard" onClick={openTyping}>
      Type
    </button>
  );
  const bottomBar = typingOpen ? (
    <TypingBar send={send} input={typingField} onDone={() => setTyping(false)} />
  ) : sideways && !watching ? null : phone && watching ? (
    <WatchingBar
      control={control}
      actions={runActions}
      elsewhere={elsewhere !== null}
      onTakeFreeTabs={() => send({ type: "takeControl" })}
    />
  ) : touchUi && canType && !sideways ? (
    <div className="phone-bottom">
      {typeButton}
      <ZoomButtons zoom={zoom} />
    </div>
  ) : null;
  const classes = [
    "live",
    fullscreen && "fullscreen",
    touchUi && "touch",
    phone && "phone",
    sideways && "sideways",
    viewport.keyboard && typingOpen && "keyboard",
    zoom.view.scale > 1 && "zoomed",
  ];

  // The run's own tab, or one opened from it while that one shows something that isn't for this viewer.
  const ownTab = tabs.find((t) => t.own) ?? tabs[0];

  return (
    <div
      className={classes.filter(Boolean).join(" ")}
      ref={frame}
      style={
        phone && viewport.height ? ({ "--vvh": `${viewport.height}px`, "--vvt": `${viewport.top}px` } as React.CSSProperties) : undefined
      }
    >
      {phone ? (
        <PhoneTop
          frame={frameOfPage}
          actions={runActions}
          control={control}
          connecting={state === "connecting"}
          sideways={sideways}
          typing={typingOpen}
          keyboard={viewport.keyboard}
          browser={browserProps}
          tools={
            <>
              {!typingOpen && typeButton}
              {canType && <ZoomPill zoom={zoom} />}
            </>
          }
        />
      ) : (
        <>
          {control && (
            <ControlBar
              control={control}
              onTakeFreeTabs={() => send({ type: "takeControl" })}
              onClaimed={() => send({ type: "claims", claims: allClaims() })}
            />
          )}
          <BrowserBar
            tabs={tabs}
            page={page}
            send={send}
            disabled={watching}
            copyDisabled={state !== "live"}
            fullscreen={fullscreen}
            onCopy={requestCopy}
            copyBusy={copyBusy}
            copyCopied={copyCopied}
            limited={limited}
            elsewhere={elsewhere !== null}
            onFullscreen={toggleFullscreen}
            downloads={downloads}
            downloadsOpen={downloadsOpen}
            seenDownloads={seenDownloads}
            onDownloads={toggleDownloads}
          />
        </>
      )}
      {phone && (
        <span className="sr-only" role="status">
          {state === "live" && control ? (watching ? "You're watching." : "You're in control.") : ""}
        </span>
      )}
      {touchUi && (
        <span className="sr-only" role="status">
          {zoomAnnouncement(zoom.view.scale)}
        </span>
      )}

      <div className="screen-wrap">
        <canvas
          ref={canvas}
          data-testid="live-canvas"
          className={watching ? "watching" : undefined}
          tabIndex={0}
          aria-label={`Live view of ${profile}'s browser; click to control it`}
          width={1280}
          height={720}
          onMouseMove={onMouse("move")}
          onMouseDown={onMouse("down")}
          onMouseUp={onMouse("up")}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={onKey("down")}
          onKeyUp={onKey("up")}
          onPaste={onPaste}
          {...touch.handlers}
        />
        {touch.ripple && <TapRipple key={touch.ripple.key} at={touch.ripple} />}
        <ZoomPills zoom={zoom} mode={dragMode} onMode={setDragMode} watching={watching} />
        {downloadToast && !downloadsOpen && (
          <DownloadToastView
            toast={downloadToast}
            watching={watching}
            profile={profile}
            onShow={() => {
              setDownloadToast(null);
              setSeenDownloads((old) => new Set([...old, ...downloads.filter((d) => d.state !== "in_progress").map((d) => d.id)]));
              setDownloadsOpen(true);
            }}
            onDismiss={() => setDownloadToast(null)}
          />
        )}
        {copyToast && (
          <div key={copyToast.key} className={`copy-toast ${copyToast.kind === "empty" ? "empty" : ""}`} role="status" aria-live="polite">
            {copyToast.kind === "copied" ? (
              <>
                <Icon name="check" size={13} className="ok" /> Copied to your clipboard
                {copyToast.truncated && " The selected text was shortened to 100,000 characters."}
              </>
            ) : (
              "Nothing selected on the page"
            )}
          </div>
        )}
        {state === "live" && elsewhere !== null && (
          <div className="screen-overlay">
            <div className="card stack" style={{ maxWidth: 360 }} role="status">
              <span>{elsewhere.charAt(0).toUpperCase() + elsewhere.slice(1)}.</span>
              {ownTab && (
                <button type="button" className="btn primary" onClick={() => send({ type: "tab", action: "activate", id: ownTab.id })}>
                  Go to the run's tab
                </button>
              )}
            </div>
          </div>
        )}
        {state !== "live" && !(phone && state === "closed") && (
          <div className="screen-overlay">
            <div className="card" style={{ maxWidth: 360 }}>
              {state === "connecting" ? "Connecting to the browser…" : `The live view ended: ${closedReason ?? "closed"}.`}
            </div>
          </div>
        )}
        {state === "closed" && phone && (
          <div className="screen-overlay">
            <div className="card stack" style={{ maxWidth: 360 }} role="status">
              <span>
                {ended
                  ? `The live view ended: ${closedReason ?? "closed"}.`
                  : `Connection lost. ${closedReason === LOST ? "" : (closedReason ?? "")}`.trim()}
              </span>
              {!ended && (
                <button type="button" className="btn primary" onClick={() => setAttempt((n) => n + 1)}>
                  Reconnect
                </button>
              )}
              {ended && frameOfPage.back && (
                <button type="button" className="btn primary" onClick={frameOfPage.back}>
                  {frameOfPage.backLabel ?? "Back"}
                </button>
              )}
            </div>
          </div>
        )}
        {select && (
          <div className="screen-overlay">
            <div className="card" style={{ width: 300 }} role="dialog" aria-label="Choose an option">
              <b>Choose an option</b>
              <div className="options">
                {select.options.map((o, i) => (
                  <button
                    // biome-ignore lint/suspicious/noArrayIndexKey: options are identified by position
                    key={i}
                    type="button"
                    className={`btn ${i === select.selected ? "primary" : ""}`}
                    disabled={o.disabled}
                    onClick={() => {
                      setSelect(null);
                      send({ type: "select", index: i });
                    }}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
              <button type="button" className="btn" onClick={() => setSelect(null)}>
                Close
              </button>
            </div>
          </div>
        )}
      </div>

      <DownloadsPanel
        open={downloadsOpen}
        items={downloads}
        watching={watching}
        profile={profile}
        onClose={() => setDownloadsOpen(false)}
      />

      {manualCopy && (
        <div className="screen-overlay copy-overlay">
          <button type="button" className="copy-backdrop" aria-label="Close copy text dialog" tabIndex={-1} onClick={closeManualCopy} />
          <div
            className="card copy-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Copy text from the page"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeManualCopy();
              } else if (e.key === "Tab") {
                const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("textarea, button:not([disabled])")];
                const first = controls[0];
                const last = controls.at(-1);
                if (e.shiftKey && document.activeElement === first) {
                  e.preventDefault();
                  last?.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                  e.preventDefault();
                  first?.focus();
                }
              }
            }}
          >
            <b>Copy text from the page</b>
            <p className="muted small" style={{ margin: "8px 0" }}>
              {window.isSecureContext
                ? "Your browser didn't allow automatic copying. Press Ctrl/Cmd+C or tap Copy below."
                : "Your browser blocks automatic copying on plain HTTP. Press Ctrl/Cmd+C or tap Copy below."}
            </p>
            <textarea
              ref={manualText}
              readOnly
              rows={4}
              aria-label="Selected text from the page"
              value={manualCopy.text}
              onCopy={() => {
                if (copyCloseTimer.current) clearTimeout(copyCloseTimer.current);
                copyCloseTimer.current = setTimeout(() => {
                  copyCloseTimer.current = null;
                  closeManualCopy();
                  showCopied(manualCopy.truncated);
                });
              }}
            />
            {manualCopy.truncated && <p className="small muted">The selected text was shortened to 100,000 characters.</p>}
            {manualCopy.note && (
              <p className="small muted">
                Couldn't access the clipboard automatically. Use your device's Copy menu on the selected text above.
              </p>
            )}
            <div className="actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  void copyText(manualCopy.text).then((ok) => {
                    if (ok) {
                      closeManualCopy();
                      showCopied(manualCopy.truncated);
                    } else {
                      setManualCopy((old) => (old ? { ...old, note: true } : old));
                      requestAnimationFrame(() => {
                        manualText.current?.focus();
                        manualText.current?.select();
                      });
                    }
                  });
                }}
              >
                Copy
              </button>
              <button type="button" className="btn" onClick={closeManualCopy}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {bottomBar}
      <div className="live-status">
        <span>
          {state !== "live"
            ? state
            : elsewhere !== null
              ? "Nothing is shown while another tab is in front."
              : watching
                ? "You're watching: input goes to the browser only while you're in control."
                : "Click the picture to control the browser; typing goes to it while it has focus."}
          {viewers > 1 ? ` · ${viewers - 1} other ${viewers === 2 ? "person is" : "people are"} watching` : ""}
        </span>
        <span>{fps} fps</span>
      </div>
      {error && (
        <div className="error small" role="alert" style={{ margin: 8 }}>
          {error}{" "}
          <button type="button" className="btn small" onClick={() => setError(null)}>
            OK
          </button>
        </div>
      )}

      {dialog && (
        <Modal title="The page asks" onClose={() => send({ type: "dialog", accept: false })}>
          <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>
            {dialog.message || (dialog.kind === "beforeunload" ? "Leave this page?" : "")}
          </p>
          {dialog.kind === "prompt" && <input aria-label="Answer" value={promptText} onChange={(e) => setPromptText(e.target.value)} />}
          <div className="actions">
            {dialog.kind !== "alert" && (
              <button type="button" className="btn" onClick={() => send({ type: "dialog", accept: false })}>
                {dialog.kind === "beforeunload" ? "Stay" : "Cancel"}
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              onClick={() => send({ type: "dialog", accept: true, ...(dialog.kind === "prompt" ? { promptText } : {}) })}
            >
              {dialog.kind === "beforeunload" ? "Leave" : "OK"}
            </button>
          </div>
        </Modal>
      )}

      {chooser && (
        <Modal title="The page asks for a file" onClose={() => send({ type: "files", files: [] })}>
          <label className="field">
            {chooser.multiple ? "Files" : "File"}
            <input type="file" multiple={chooser.multiple} onChange={(e) => void chooseFiles(e.target.files)} />
          </label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => send({ type: "files", files: [] })}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Where a tap landed, for a moment. */
function TapRipple({ at }: { at: { x: number; y: number } }) {
  return <span className="tap-ripple" style={{ left: at.x, top: at.y }} aria-hidden="true" />;
}
