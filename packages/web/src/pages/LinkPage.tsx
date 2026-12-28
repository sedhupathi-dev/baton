/**
 * The page behind a takeover link. It is outside the app: no sidebar and no other page, and its requests are its own,
 * so that a session that ends here doesn't send anyone to the sign-in page.
 */
import { ApiError, createClient, LINK_REQUEST_HEADER, type LinkSessionInfo, type RunDetail, WEB_REQUEST_HEADER } from "@baton/shared";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { errorText } from "../api.ts";
import { readClaim, writeClaim } from "../claims.ts";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Logo } from "../components/Logo.tsx";
import { RunStatusPill } from "../components/RunStatus.tsx";
import { time } from "../format.ts";
import { linkSecret, onLinkSecret } from "../linkSecret.ts";
import { LiveAccessContext } from "../live/access.ts";
import { LiveView } from "../live/LiveView.tsx";
import { PHONE_QUERY, useMedia } from "../live/phone/useViewport.ts";

/** As the browser itself (its sign-in, if it has one): only to look at a link and use it. */
const plain = createClient({ url: window.location.origin, headers: { [WEB_REQUEST_HEADER]: "1" } });
/** As the link's session, which is for one run. */
const linked = createClient({ url: window.location.origin, headers: { [WEB_REQUEST_HEADER]: "1", [LINK_REQUEST_HEADER]: "1" } });

const TOUCH_EVERY_MS = 30_000;

/** Takes the run over for this tab. Someone else may hold it: the page then says so. */
const takeOver = (runId: string) =>
  linked
    .call("runs.claim", { params: { id: runId }, body: { as: "web" } })
    .then(({ claimId }) => writeClaim(runId, claimId))
    .catch(() => {});

const retry = (count: number, error: unknown) => !(error instanceof ApiError && error.status < 500) && count < 2;

export function LinkPage() {
  const [queries] = useState(() => new QueryClient({ defaultOptions: { queries: { retry } } }));
  const secret = useSyncExternalStore(onLinkSecret, linkSecret);
  return (
    <QueryClientProvider client={queries}>
      {/* Another link starts over. */}
      <Link_ key={secret} secret={secret} />
    </QueryClientProvider>
  );
}

function Frame({ children, wide = false }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "link-wrap wide" : "link-wrap"}>
      <div className="brand login-brand">
        <Logo />
      </div>
      {children}
    </div>
  );
}

function Link_({ secret }: { secret: string }) {
  // The session this browser already has from a link: what a reload of this page finds again.
  const session = useQuery({
    queryKey: ["link-session"],
    queryFn: async () => (await linked.call("session.get").catch(() => null))?.link ?? null,
    enabled: secret === "",
  });
  const [used, setUsed] = useState<LinkSessionInfo | null>(null);
  // A link in the address is never answered with what another one gave this tab.
  const current = used ?? (secret === "" ? session.data : null);
  if (current) return <Session session={current} />;
  if (secret) return <Offer secret={secret} onUsed={setUsed} />;
  if (session.isLoading) return <Frame>{null}</Frame>;
  return (
    <Frame>
      <div className="card link-card">
        <h1>No link to use</h1>
        <p className="muted">Open the takeover link again, or ask for a new one.</p>
      </div>
    </Frame>
  );
}

/** What the link is for, and the one button that uses it. */
function Offer({ secret, onUsed }: { secret: string; onUsed: (session: LinkSessionInfo) => void }) {
  const info = useQuery({
    queryKey: ["link", secret],
    queryFn: () => plain.call("link.open", { body: { secret } }),
    staleTime: Number.POSITIVE_INFINITY,
    // Not kept once another link is shown: this one may have been used by the time it's followed again.
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const [wantsSignIn, setWantsSignIn] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const signedInAs = info.data?.signedInAs ?? null;
  const signingIn = info.data?.needsSignIn === true || wantsSignIn;
  const going = info.data?.session ?? null;

  const take = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const who = signingIn ? { password, ...(name.trim() ? { user: name.trim() } : {}) } : {};
      const session = await plain.call("link.use", { body: { secret, ...who } });
      // Using the link takes the run over.
      await takeOver(session.runId);
      onUsed(session);
    } catch (err) {
      // The sign-in this browser had is gone: ask for one.
      if (err instanceof ApiError && err.status === 401) setWantsSignIn(true);
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  // Also from another tab: this link's own claim is replaced.
  const goOn = async (session: LinkSessionInfo) => {
    setBusy(true);
    await takeOver(session.runId);
    onUsed(session);
  };

  return (
    <Frame>
      {info.error && (
        <div className="card link-card">
          <h1>This link can't be used</h1>
          <p className="muted">{errorText(info.error)}</p>
        </div>
      )}
      {info.data && going && (
        <div className="card link-card">
          <h1>You're already in</h1>
          <p className="muted">
            This browser still has this link's session, as <b>{going.name}</b>, for {info.data.automation} on {info.data.profile}.
          </p>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void goOn(going)}>
            Go on
          </button>
        </div>
      )}
      {info.data && !going && (
        // Were the script not to run, a password must never end up in the address.
        <form className="card link-card" method="post" onSubmit={(e) => void take(e)}>
          <h1>A run needs someone</h1>
          <dl className="link-facts">
            <dt>Automation</dt>
            <dd>{info.data.automation}</dd>
            <dt>Profile</dt>
            <dd>{info.data.profile}</dd>
            {info.data.reason && (
              <>
                <dt>Why</dt>
                <dd>{info.data.reason}</dd>
              </>
            )}
          </dl>
          {info.data.controlled && (
            <p className="small">
              <b>Someone is in control of this run right now.</b> Using the link doesn't take it from them.
            </p>
          )}
          {signedInAs !== null && !signingIn && (
            <p className="small">
              Signed in as <b>{signedInAs}</b>.
            </p>
          )}
          {signingIn && (
            <>
              <label className="field">
                Name
                <input
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="field">
                Password
                <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
            </>
          )}
          <ErrorBox error={error} />
          <button type="submit" className="btn primary" disabled={busy || (signingIn && !password)}>
            {busy ? "Taking over…" : signingIn ? "Sign in and take over" : "Take over"}
          </button>
          {!info.data.needsSignIn && (
            <button
              type="button"
              className="btn ghost small"
              onClick={() => {
                setWantsSignIn((on) => !on);
                setPassword("");
              }}
            >
              {signedInAs !== null
                ? wantsSignIn
                  ? `Go on as ${signedInAs}`
                  : "Use another account"
                : wantsSignIn
                  ? "Go on without signing in"
                  : "Sign in instead"}
            </button>
          )}
          <span className="muted small">The link works once. What it gives is this run only, for at most 60 minutes.</span>
        </form>
      )}
    </Frame>
  );
}

/** The one run of the link's session. */
function Session({ session }: { session: LinkSessionInfo }) {
  const id = session.runId;
  const run = useQuery({
    queryKey: ["link-run", id],
    queryFn: () => linked.call("runs.get", { params: { id } }),
    refetchInterval: (q) => (q.state.error instanceof ApiError ? false : 2000),
  });
  const ended = run.error instanceof ApiError && (run.error.status === 401 || run.error.status === 403);
  const signOut = useMutation({ mutationFn: () => linked.call("session.delete") });
  // The claim made by the button is stored; `taken` is for a browser that refuses storage.
  const [taken, setTaken] = useState<string | null>(null);
  const claim = readClaim(id) ?? taken;
  // A claim of this tab's that the server no longer takes: the link's holder is named the same in every tab.
  const [lost, setLost] = useState<string | null>(null);
  const mine = run.data?.status === "needs_takeover" && run.data.controller?.name === session.name && claim !== null && claim !== lost;
  // Without a sign-in the server refuses "keep", so the live view doesn't offer it.
  const access = useMemo(() => ({ api: linked, linked: true, keeps: session.signedIn }), [session.signedIn]);
  // On a phone the live view fills the window while this page holds the run, with these actions in its bars.
  const phone = useMedia(PHONE_QUERY);
  const covered = phone && mine;

  if (ended || signOut.isSuccess)
    return (
      <Frame>
        <div className="card link-card">
          <h1>This link's session has ended</h1>
          <p className="muted">
            {signOut.isSuccess ? "You left it." : "The run is over, the time is up, or the link was revoked."} You can close this page.
          </p>
        </div>
      </Frame>
    );
  const r = run.data;
  return (
    <Frame wide>
      <div className="card link-run" style={covered ? { display: "none" } : undefined}>
        <div className="link-run-head">
          <h1>
            {r ? r.automation : "Loading…"} <span className="muted light">on</span> {session.profile}
          </h1>
          {r && <RunStatusPill status={r.status} />}
        </div>
        {r?.reason && r.status === "needs_takeover" && <p className="link-reason">{r.reason}</p>}
        {r && <Controls run={r} session={session} claim={claim} mine={mine} covered={covered} onTaken={setTaken} onLost={setLost} />}
        <div className="link-run-foot">
          <span className="muted small">For this run only, until {time(session.until)}.</span>
          <button type="button" className="btn ghost small" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
            Leave
          </button>
        </div>
        <ErrorBox error={run.error ?? signOut.error} />
      </div>
      {/* Only while this page holds the run; another claim is another view. */}
      {mine && (
        <LiveAccessContext.Provider value={access}>
          <LiveView
            key={claim}
            profile={session.profile}
            limited
            frame={{
              title: r ? `${r.automation} · ${session.profile}` : session.profile,
              claim: claim ?? undefined,
              info: { reason: r?.reason ?? null, until: session.until },
              onLeave: () => signOut.mutate(),
              error: run.error ?? signOut.error,
            }}
          />
        </LiveAccessContext.Provider>
      )}
    </Frame>
  );
}

function Controls({
  run: r,
  session,
  claim,
  mine,
  covered,
  onTaken,
  onLost,
}: {
  run: RunDetail;
  session: LinkSessionInfo;
  claim: string | null;
  mine: boolean;
  /** Not shown: the live view's bars have these actions. Still keeps control. */
  covered: boolean;
  onTaken: (claim: string) => void;
  onLost: (claim: string) => void;
}) {
  const id = r.id;
  const queries = useQueryClient();
  const refresh = () => void queries.invalidateQueries({ queryKey: ["link-run", id] });
  const steps = useQuery({
    queryKey: ["link-automation", r.automation],
    queryFn: () => linked.call("automations.get", { params: { name: r.automation } }),
    enabled: session.signedIn,
  });
  const [from, setFrom] = useState("");
  const take = useMutation({
    mutationFn: () => linked.call("runs.claim", { params: { id }, body: { as: "web" } }),
    onSuccess: ({ claimId }) => {
      writeClaim(id, claimId);
      onTaken(claimId);
      refresh();
    },
  });
  const held = () => ({ claim: claim ?? "" });
  const resume = useMutation({
    mutationFn: () => linked.call("runs.resume", { params: { id }, body: { ...held(), ...(from ? { from } : {}) } }),
    onSuccess: refresh,
  });
  const release = useMutation({ mutationFn: () => linked.call("runs.release", { params: { id }, body: held() }), onSuccess: refresh });
  const park = useMutation({ mutationFn: () => linked.call("runs.park", { params: { id }, body: held() }), onSuccess: refresh });

  // Keep control while this page is open. Also asked whenever control was taken anew (`since`), maybe by another tab.
  const since = r.controller?.since;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `since` is why to ask again, not what is sent
  useEffect(() => {
    if (!mine || !claim) return;
    const touch = () =>
      void linked.call("runs.touch", { params: { id }, body: { claim } }).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 409) onLost(claim);
      });
    touch();
    const timer = setInterval(touch, TOUCH_EVERY_MS);
    return () => clearInterval(timer);
  }, [mine, id, claim, since, onLost]);
  const otherTab = r.status === "needs_takeover" && r.controller?.name === session.name && !mine;

  const error = take.error ?? resume.error ?? release.error ?? park.error;
  if (covered) return null;
  return (
    <div className="stack tight">
      {r.status === "needs_takeover" && !r.controller && (
        <button type="button" className="btn primary" disabled={take.isPending} onClick={() => take.mutate()}>
          {take.isPending ? "Taking control…" : "Take control"}
        </button>
      )}
      {otherTab && (
        <>
          <span className="small">
            <b>{claim ? "Control moved to another tab." : "You're in control in another tab."}</b>
          </span>
          <button type="button" className="btn primary" disabled={take.isPending} onClick={() => take.mutate()}>
            Take control here
          </button>
        </>
      )}
      {r.status === "needs_takeover" && r.controller && !mine && !otherTab && (
        <span>
          <b>{r.controller.name}</b> is in control. You can take over when they let go.
        </span>
      )}
      {mine && (
        <>
          <span className="small">
            <b>You're in control.</b>{" "}
            <span className="muted">
              {r.atEnd ? "Look around in the browser below, then finish." : "Fix it in the browser below, then resume."}
            </span>
          </span>
          <div className="row">
            {session.signedIn && !r.atEnd && (
              <select aria-label="Resume at" value={from} onChange={(e) => setFrom(e.target.value)}>
                <option value="">where it stopped</option>
                {steps.data?.info?.steps.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="btn primary" disabled={resume.isPending} onClick={() => resume.mutate()}>
              {r.atEnd ? "Finish" : "Resume"}
            </button>
            <button type="button" className="btn ghost" disabled={release.isPending} onClick={() => release.mutate()}>
              Release
            </button>
            <button type="button" className="btn ghost" disabled={park.isPending} onClick={() => park.mutate()}>
              Park
            </button>
          </div>
        </>
      )}
      {(r.status === "running" || r.status === "queued" || r.status === "resting") && (
        <span className="muted">The script is running. If it needs someone again, you can take control here.</span>
      )}
      {r.status === "parked" && <span className="muted">The run is parked: its tab is closed until it is resumed.</span>}
      <ErrorBox error={error} />
    </div>
  );
}
