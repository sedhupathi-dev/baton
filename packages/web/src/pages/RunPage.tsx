import { type AutomationStep, isActiveRun, isUnfinishedRun, type LogLine, type RunDetail, runFileUrl } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api, keys } from "../api.ts";
import { readClaim } from "../claims.ts";
import { BackButton } from "../components/BackButton.tsx";
import { CopyButton, downloadText } from "../components/Copy.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon, type IconName } from "../components/Icon.tsx";
import { Modal } from "../components/Modal.tsx";
import { ProfileLink } from "../components/ProfileLink.tsx";
import { RunStatusPill } from "../components/RunStatus.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { TakeoverPanel } from "../components/TakeoverPanel.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useNow } from "../components/When.tsx";
import { ago, clock, duration, exactTime, formatDurationMs, formatDurationMsLong, localDateTime } from "../format.ts";
import { useCan, useIsOperator } from "../roles.ts";

const LEVEL_CLASS = { info: "", warn: "warn", error: "bad" } as const;

/** Runs that stopped on a problem someone has to look at; they get the problem layout. */
const PROBLEM = new Set<RunDetail["status"]>(["needs_takeover", "failed", "parked"]);

/** Format an ISO timestamp for `<input type="datetime-local">`. */
function toDateTimeLocal(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * One run. Two layouts: when it stopped on a problem, the page is the problem (the screen where it stopped, what's
 * wrong, what to do, what happened just before); otherwise it's the progress (steps, then the log).
 */
export function RunPage({ id }: { id: string }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const run = useQuery({
    queryKey: keys.run(id),
    queryFn: () => api.call("runs.get", { params: { id } }),
    refetchInterval: (q) => (q.state.data && isUnfinishedRun(q.state.data.status) ? 2000 : false),
  });
  const unfinished = run.data ? isUnfinishedRun(run.data.status) : false;
  const stop = useMutation({
    mutationFn: () => api.call("runs.stop", { params: { id } }),
    onSuccess: (r) => {
      queries.setQueryData(keys.run(id), r);
      void queries.invalidateQueries({ queryKey: keys.runs });
    },
  });
  // A new run with the same input (for runs that have ended).
  const again = useMutation({
    // By run id: the server keeps the input, whose sensitive values it never sends out.
    mutationFn: (r: RunDetail) => api.call("runs.start", { body: { automation: r.automation, profile: r.profile, inputFrom: r.id } }),
    onSuccess: async (next) => {
      await queries.invalidateQueries({ queryKey: keys.runs });
      await navigate({ to: "/runs/$id", params: { id: next.id } });
    },
  });
  const r = run.data;
  return (
    <div className="page page-wide">
      <header className="page-header">
        <nav className="crumbs small" aria-label="Breadcrumb">
          <BackButton to="/runs" search={{}} />
          <Link to="/runs" search={{}}>
            Runs
          </Link>
          <Icon name="chevron" size={12} />
          <span className="muted mono">{id}</span>
          <CopyButton text={id} label="Copy run id" />
        </nav>
        <div className="page-head">
          <div className="title-block">
            <h1>
              {r ? (
                <>
                  {r.automation} <span className="muted light">on</span> <ProfileLink className="title-link" name={r.profile} />
                </>
              ) : (
                <>
                  Run <code>{id}</code>
                </>
              )}
            </h1>
            {r && <MetaLine run={r} />}
          </div>
          <div className="row">
            {r && !unfinished && (
              <button type="button" className="btn" disabled={again.isPending} onClick={() => again.mutate(r)}>
                <Icon name="play" size={14} />
                Run again
              </button>
            )}
            {unfinished && (
              <button type="button" className="btn ghost danger" disabled={stop.isPending} onClick={() => stop.mutate()}>
                <Icon name="stop" size={14} />
                {stop.isPending ? "Stopping…" : "Stop"}
              </button>
            )}
          </div>
        </div>
      </header>
      <ErrorBox error={run.error ?? stop.error ?? again.error} />
      {run.isLoading && !r && <TableSkeleton rows={4} label="Loading run" />}
      {r && (PROBLEM.has(r.status) ? <ProblemView run={r} /> : <ProgressView run={r} />)}
      {r && <RunStatsPanel run={r} />}
      {r && <More run={r} />}
    </div>
  );
}

/** Status first, then the facts people glance at, in one line under the title. */
function MetaLine({ run: r }: { run: RunDetail }) {
  const now = useNow();
  const took = duration(r.startedAt, r.endedAt);
  // Held at the end, its work is done: no "running for".
  const running = isActiveRun(r.status) && !r.atEnd ? duration(r.startedAt, new Date(now).toISOString()) : null;
  return (
    <div className="meta-line">
      <span>
        <RunStatusPill status={r.status} />
      </span>
      <span>
        <RunTimes run={r} now={now} />
      </span>
      {took && <span>took {took}</span>}
      {!took && running && <span>running for {running}</span>}
      <span>{r.pace} pace</span>
      {r.priority !== 0 && <span>priority {r.priority}</span>}
      {r.notBefore && (r.status === "queued" || r.status === "resting") && <span>scheduled {localDateTime(r.notBefore)}</span>}
    </div>
  );
}

/**
 * The moment that matters for the run's status ("ended 2h ago", "started 5m ago", "queued just now"), with all three
 * exact times in a tooltip.
 */
function RunTimes({ run: r, now }: { run: RunDetail; now: number }) {
  const [word, at] = r.endedAt ? ["ended", r.endedAt] : r.startedAt ? ["started", r.startedAt] : ["queued", r.createdAt];
  return (
    <Tooltip label={`${word} ${ago(at, now)}`}>
      <dl className="facts">
        <dt>Queued</dt>
        <dd>{exactTime(r.createdAt)}</dd>
        <dt>Started</dt>
        <dd>{r.startedAt ? exactTime(r.startedAt) : "not yet"}</dd>
        <dt>Ended</dt>
        <dd>{r.endedAt ? exactTime(r.endedAt) : "not yet"}</dd>
      </dl>
    </Tooltip>
  );
}

/** The automation's steps (for the step bar and each step's description); empty until loaded. */
function useSteps(r: RunDetail): AutomationStep[] {
  const automation = useQuery({
    queryKey: [...keys.automations, r.automation],
    queryFn: () => api.call("automations.get", { params: { name: r.automation } }),
  });
  return automation.data?.info?.steps ?? [];
}

function ViewBrowser({ run: r, primary = false }: { run: RunDetail; primary?: boolean }) {
  // An operator only gets to see the browser of a waiting run that this tab holds.
  if (useIsOperator() && !(r.status === "needs_takeover" && readClaim(r.id))) return null;
  return (
    <Link className={primary ? "btn primary" : "btn"} to="/profiles/$name/live" params={{ name: r.profile }} search={{}}>
      <Icon name="browser" size={14} />
      View browser
    </Link>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The problem layout: needs takeover, failed, parked.

const PROBLEM_LOOK: Record<string, { tone: string; icon: IconName; fallback: string }> = {
  needs_takeover: { tone: "warn", icon: "hand", fallback: "It needs someone" },
  failed: { tone: "bad", icon: "alert", fallback: "It failed" },
  parked: { tone: "neutral", icon: "pause", fallback: "Parked" },
};

/** A run held after its last item: nothing went wrong, it waits for a look. */
const AT_END_LOOK = { tone: "ok", icon: "check" as IconName, fallback: "All done; waiting for a look before it finishes" };

/** A waiting run that resumes once its `until` check passes. */
const SOLVE_WORDS: Record<NonNullable<RunDetail["solveCheck"]>["state"], string> = {
  watching: "Resumes by itself once solved",
  paused: "Held: won't resume by itself until released",
  solved: "Solved: resuming in a moment",
};

function ProblemView({ run: r }: { run: RunDetail }) {
  const steps = useSteps(r);
  const operator = useIsOperator();
  return (
    <>
      <div className={operator ? "problem alone" : "problem"}>
        {!operator && <Screens run={r} hero />}
        <div className="problem-side">
          <WhatsWrong run={r} steps={steps} />
          <Log run={r} follow compact />
        </div>
      </div>
      <Stepper run={r} steps={steps} />
    </>
  );
}

/** The minimum to act on: what's wrong, where, and what you can do. */
function WhatsWrong({ run: r, steps }: { run: RunDetail; steps: AutomationStep[] }) {
  const navigate = useNavigate();
  const look = r.atEnd ? AT_END_LOOK : (PROBLEM_LOOK[r.status] ?? { tone: "neutral", icon: "alert" as IconName, fallback: "Stopped" });
  // A run held at the end isn't at any step.
  const at = r.atEnd ? null : (r.unfinishedStep ?? r.step);
  const describe = steps.find((s) => s.name === at)?.describe;
  const canView = r.status === "needs_takeover";
  return (
    <section className={`callout ${look.tone}`} aria-label={r.atEnd ? "Held at the end" : "What's wrong"}>
      <div className="callout-head">
        <span className="callout-icon">
          <Icon name={look.icon} size={18} />
        </span>
        <div className="callout-text">
          <h2 className="callout-reason" role="status">
            {r.reason ?? look.fallback}
          </h2>
          {at && (
            <span className="small muted">
              at <b className="fg">{at}</b>
              {describe ? `: ${describe}` : ""}
              {r.item ? ` · item ${Math.min(r.item.index + 1, r.item.total)} of ${r.item.total}` : ""}
            </span>
          )}
          {r.solveCheck && (
            <span className="chip">
              <Icon name="clock" size={12} />
              {SOLVE_WORDS[r.solveCheck.state]}
            </span>
          )}
        </div>
      </div>
      {r.status !== "failed" && (
        <TakeoverPanel
          run={r}
          extra={canView ? <ViewBrowser run={r} /> : null}
          // Taking control is for fixing the page: go straight to its browser (the claim stays with this tab).
          onTaken={() => void navigate({ to: "/profiles/$name/live", params: { name: r.profile }, search: {} })}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The progress layout: queued, running, resting, done, stopped.

function ProgressView({ run: r }: { run: RunDetail }) {
  const steps = useSteps(r);
  const current = r.status !== "done" ? steps.find((s) => s.name === r.step) : undefined;
  const operator = useIsOperator();
  const hasShots = !operator && r.files.some((f) => f.name.endsWith(".png"));
  const canEditSchedule = r.status === "queued" || r.status === "resting";
  return (
    <>
      <section className="panel progress-panel" aria-label="Progress">
        <Stepper run={r} steps={steps} bare />
        {current && (
          <p className="step-now small">
            <b>{current.name}</b>
            {current.describe ? `: ${current.describe}` : ""}
          </p>
        )}
        {r.reason && r.status === "stopped" && (
          <p className="small muted" role="status">
            {r.reason}
          </p>
        )}
        {r.waitingFor && <p className="small">Waiting: {r.waitingFor}.</p>}
        {r.unfinishedStep && r.status === "queued" && <p className="small muted">Continues after {r.unfinishedStep} was cut off.</p>}
        {(r.status === "running" || r.status === "resting") && (
          <TakeoverPanel run={r} extra={r.status === "running" ? <ViewBrowser run={r} /> : null} />
        )}
        {canEditSchedule && <ScheduleEditor run={r} />}
      </section>
      {isUnfinishedRun(r.status) ? (
        // Still going: the live log first; screenshots are older than what it shows.
        <>
          <Log run={r} follow />
          {hasShots && <Screens run={r} />}
        </>
      ) : (
        // Ended: what it captured first; a finished run's log is kept folded at the bottom.
        <>
          {hasShots && <Screens run={r} />}
          <Log run={r} follow={false} folded={r.status === "done"} />
        </>
      )}
    </>
  );
}

/** Inline priority & start-time editor for queued or resting runs (uses `runs.patch`). */
function ScheduleEditor({ run: r }: { run: RunDetail }) {
  const queries = useQueryClient();
  const can = useCan();
  const [editing, setEditing] = useState(false);
  const [priority, setPriority] = useState(String(r.priority));
  const [notBefore, setNotBefore] = useState(() => toDateTimeLocal(r.notBefore));
  const [validationError, setValidationError] = useState<string | null>(null);

  const patch = useMutation({
    mutationFn: (body: { priority?: number; notBefore?: string | null }) => api.call("runs.patch", { params: { id: r.id }, body }),
    onSuccess: (updated) => {
      queries.setQueryData(keys.run(r.id), updated);
      void queries.invalidateQueries({ queryKey: keys.runs });
      setEditing(false);
      setValidationError(null);
    },
  });

  const openEditor = () => {
    setPriority(String(r.priority));
    setNotBefore(toDateTimeLocal(r.notBefore));
    setValidationError(null);
    setEditing(true);
  };

  if (!editing) {
    return (
      <div className="schedule-editor">
        <div className="row">
          <span className="small muted">
            Priority <b className="fg num">{r.priority}</b>
            {r.notBefore ? ` · starts after ${localDateTime(r.notBefore)}` : " · starts as soon as a slot is free"}
          </span>
          {can("runs.patch") && (
            <button type="button" className="btn small ghost" onClick={openEditor}>
              <Icon name="sliders" size={13} />
              Edit schedule
            </button>
          )}
        </div>
      </div>
    );
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(priority);
    if (!Number.isInteger(num) || num < -100 || num > 100) {
      setValidationError("Priority must be an integer between -100 and 100.");
      return;
    }
    setValidationError(null);
    patch.mutate({
      priority: num,
      notBefore: notBefore ? new Date(notBefore).toISOString() : null,
    });
  };

  return (
    <div className="schedule-editor">
      <form className="schedule-form" onSubmit={submit} aria-label="Edit run schedule">
        <label className="field">
          Priority
          <input type="number" min={-100} max={100} step={1} value={priority} onChange={(e) => setPriority(e.target.value)} />
        </label>
        <label className="field">
          Start after
          <input type="datetime-local" value={notBefore} onChange={(e) => setNotBefore(e.target.value)} />
        </label>
        {notBefore && (
          <button type="button" className="btn small ghost" onClick={() => setNotBefore("")}>
            Clear time
          </button>
        )}
        <button type="submit" className="btn small primary" disabled={patch.isPending}>
          {patch.isPending ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn small" disabled={patch.isPending} onClick={() => setEditing(false)}>
          Cancel
        </button>
      </form>
      {validationError && (
        <div className="error small" role="alert">
          {validationError}
        </div>
      )}
      <ErrorBox error={patch.error} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Shared parts.

/**
 * The automation's steps on one line (scrolls sideways when long), the current one marked; items as a bar. Which
 * steps ran comes from the log (steps can branch, so "before the current one" isn't the same as "ran"): in the
 * current item while it runs, in any item once it's done; a finished run's steps that never ran are shown faded.
 */
function Stepper({ run: r, steps, bare = false }: { run: RunDetail; steps: AutomationStep[]; bare?: boolean }) {
  const list = useRef<HTMLOListElement>(null);
  const log = useQuery({
    queryKey: [...keys.run(r.id), "log"],
    queryFn: () => api.call("runs.log", { params: { id: r.id } }),
  });
  const allDone = r.status === "done";
  const tone = r.status === "failed" ? "bad" : r.status === "needs_takeover" ? "warn" : r.status === "running" ? "info" : "neutral";
  const item = r.item ? Math.min(r.item.index + 1, r.item.total) : null;
  const itemIndex = r.item?.index ?? null;
  const ran = new Set(
    (log.data?.lines ?? []).filter((l) => l.step !== null && (allDone || l.item === itemIndex)).map((l) => l.step as string),
  );
  // With many steps the bar scrolls sideways: keep the current one in view.
  const currentName = allDone ? null : r.step;
  const count = steps.length;
  useEffect(() => {
    if (!currentName || count === 0) return;
    list.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [currentName, count]);
  if (!steps.length && !r.item) return null;
  const body = (
    <>
      {steps.length > 0 && (
        <ol className="stepper" ref={list} aria-label="Steps">
          {steps.map((s, i) => {
            const current = !allDone && s.name === r.step;
            const done = !current && ran.has(s.name);
            const cls = current ? `current ${tone}` : done ? "done" : allDone ? "skipped" : "";
            const words = [s.describe, s.once ? "never runs twice for the same item" : null, cls === "skipped" ? "didn't run" : null];
            return (
              <li
                key={s.name}
                className={cls}
                aria-current={current ? "step" : undefined}
                title={words.filter(Boolean).join(" · ") || undefined}
              >
                <span className="step-dot">{done ? <Icon name="check" size={12} /> : i + 1}</span>
                <span className="step-name">{s.name}</span>
              </li>
            );
          })}
        </ol>
      )}
      {r.item && item !== null && (
        <div className="items">
          <span className="small muted">
            Item <b className="num">{allDone ? r.item.total : item}</b> of <span className="num">{r.item.total}</span>
          </span>
          <span className="items-bar" aria-hidden="true">
            <span style={{ width: `${((allDone ? r.item.total : item - 1) / Math.max(1, r.item.total)) * 100}%` }} />
          </span>
        </div>
      )}
    </>
  );
  return bare ? <div className="progress">{body}</div> : <div className="progress panel">{body}</div>;
}

/**
 * What a screenshot is, from its name: baton's own when a step stopped or during a takeover, otherwise one the
 * automation took ("photo-added" → "photo added").
 */
function shotTitle(name: string): string {
  const base = name.replace(/\.png$/, "");
  if (base.startsWith("failed-")) return `Where ${base.slice("failed-".length)} stopped`;
  if (base === "end") return "Where it ended";
  const takeover = /^takeover-(\d+)$/.exec(base);
  if (takeover) return `During the takeover, ${clock(new Date(Number(takeover[1])).toISOString())}`;
  return base.replaceAll("-", " ");
}

/** Screenshots. `hero`: the screen where it stopped, big, with the others as a strip below. */
function Screens({ run: r, hero: withHero = false }: { run: RunDetail; hero?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const shots = r.files.filter((f) => f.name.endsWith(".png")).map((f) => f.name);
  const aria = r.files.find((f) => f.name.endsWith(".aria.txt"));
  const ariaText = useQuery({
    queryKey: [...keys.run(r.id), "file", aria?.name],
    enabled: !!aria,
    queryFn: async () => {
      const res = await fetch(runFileUrl(r.id, aria?.name ?? ""));
      if (!res.ok) throw new Error(`could not read ${aria?.name}`);
      return res.text();
    },
  });
  const stoppedAt = r.unfinishedStep ?? r.step;
  const hero = withHero ? (shots.find((n) => n === (r.atEnd ? "end.png" : `failed-${stoppedAt}.png`)) ?? shots.at(-1)) : undefined;
  const rest = shots.filter((n) => n !== hero);
  return (
    <section className="panel" aria-label="Screens">
      {!hero && (
        <div className="panel-head">
          <h3>Screens</h3>
          <span className="small muted num">{shots.length}</span>
        </div>
      )}
      {hero ? (
        <Shot run={r} name={hero} big onOpen={setOpen} caption={r.error?.url ?? undefined} />
      ) : (
        withHero && <div className="no-shot muted small">No screenshot of where it stopped.</div>
      )}
      {rest.length > 0 && (
        <div className="shots">
          {rest.map((n) => (
            <Shot key={n} run={r} name={n} onOpen={setOpen} />
          ))}
        </div>
      )}
      {aria && (
        <details className="fold">
          <summary>The page as text</summary>
          <pre className="block">{ariaText.data ?? "…"}</pre>
        </details>
      )}
      {open && (
        <Modal title={shotTitle(open)} onClose={() => setOpen(null)} wide>
          <img className="lightbox-img" src={runFileUrl(r.id, open)} alt={`Screenshot ${open} (full size)`} />
          <div className="actions">
            <a className="btn" href={runFileUrl(r.id, open)} target="_blank" rel="noreferrer">
              <Icon name="external" size={14} />
              Open in a new tab
            </a>
            <button type="button" className="btn primary" onClick={() => setOpen(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function Shot({
  run: r,
  name,
  big = false,
  caption,
  onOpen,
}: {
  run: RunDetail;
  name: string;
  big?: boolean;
  caption?: string | undefined;
  onOpen: (name: string) => void;
}) {
  return (
    <figure className={big ? "shot big" : "shot"}>
      <a
        href={runFileUrl(r.id, name)}
        target="_blank"
        rel="noreferrer"
        title={name}
        onClick={(e) => {
          // A plain click opens it here; middle-click and Ctrl-click still open a new tab.
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
          e.preventDefault();
          onOpen(name);
        }}
      >
        <img src={runFileUrl(r.id, name)} alt={`Screenshot ${name}`} loading="lazy" />
      </a>
      <figcaption className="small">
        <span>{shotTitle(name)}</span>
        {caption && <span className="muted mono">{caption}</span>}
      </figcaption>
    </figure>
  );
}

/**
 * Log lines in runs of the same item, so a run over many items reads item by item. Baton's own lines (no item, such
 * as "resumed at open") stay in the group they happened in instead of starting a new one.
 */
function byItem(lines: LogLine[]): { item: number | null; lines: LogLine[] }[] {
  const groups: { item: number | null; lines: LogLine[] }[] = [];
  for (const l of lines) {
    const last = groups.at(-1);
    if (last && (l.item === null || last.item === l.item)) last.lines.push(l);
    else if (last && last.item === null) {
      last.item = l.item;
      last.lines.push(l);
    } else groups.push({ item: l.item, lines: [l] });
  }
  return groups;
}

/** The log as plain text, one line per entry: "21:19:51  INFO   next #1   started". */
function logText(lines: LogLine[]): string {
  return lines
    .map((l) => {
      const where = l.step ? `${l.step}${l.item !== null ? ` #${l.item + 1}` : ""}` : "";
      return `${new Date(l.at).toLocaleString()}  ${l.level.toUpperCase().padEnd(5)}  ${where.padEnd(14)}  ${l.message}`;
    })
    .join("\n");
}

/**
 * The log. `follow`: keep the newest lines in view (a live run, or a problem, where what just happened matters).
 * `folded`: closed until opened, with its size in the summary (a finished run).
 */
function Log({
  run: r,
  follow,
  compact = false,
  folded = false,
}: {
  run: RunDetail;
  follow: boolean;
  compact?: boolean;
  folded?: boolean;
}) {
  const active = isActiveRun(r.status);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const log = useQuery({
    queryKey: [...keys.run(r.id), "log"],
    queryFn: () => api.call("runs.log", { params: { id: r.id } }),
    refetchInterval: active || r.status === "needs_takeover" ? 2000 : false,
  });
  const all = log.data?.lines ?? [];
  const problems = all.filter((l) => l.level !== "info").length;
  const lines = problemsOnly ? all.filter((l) => l.level !== "info") : all;
  // Follow new lines as long as the reader is at the bottom; leave them alone once they scroll up.
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && follow && atBottom.current && lines.length) el.scrollTop = el.scrollHeight;
  }, [lines.length, follow]);
  const total = r.item?.total;
  const tools = (
    <div className="log-tools">
      <fieldset className="segmented">
        <legend className="sr-only">Show</legend>
        <button type="button" aria-pressed={!problemsOnly} onClick={() => setProblemsOnly(false)}>
          All <span className="muted num">{all.length}</span>
        </button>
        <button type="button" aria-pressed={problemsOnly} onClick={() => setProblemsOnly(true)} disabled={problems === 0}>
          Problems <span className="muted num">{problems}</span>
        </button>
      </fieldset>
      <CopyButton text={logText(all)} label="Copy the log" />
      <button
        type="button"
        className="icon-btn"
        aria-label="Download the log"
        title="Download the log"
        disabled={all.length === 0}
        onClick={() => downloadText(`${r.id}-log.txt`, `${logText(all)}\n`)}
      >
        <Icon name="download" size={14} />
      </button>
    </div>
  );
  const body = (
    <div
      className="log"
      role="log"
      aria-label="Run log"
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {byItem(lines).map((g, gi) => (
        // groups only grow at the end, so their position is a stable key
        // biome-ignore lint/suspicious/noArrayIndexKey: append-only list
        <div key={gi} className="log-group">
          {g.item !== null && (total ?? 0) > 1 && (
            <div className="log-item">
              Item {g.item + 1}
              {total ? ` of ${total}` : ""}
            </div>
          )}
          {g.lines.map((l, i) => {
            const prev = g.lines[i - 1];
            const newStep = !prev || prev.step !== l.step;
            const quiet = l.level === "info" && /^page → /.test(l.message);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: append-only list
              <div key={i} className={`log-line ${LEVEL_CLASS[l.level]}${quiet ? " quiet" : ""}`}>
                <span className="log-time" title={new Date(l.at).toLocaleString()}>
                  {clock(l.at)}
                </span>
                <span className="log-step">{newStep ? (l.step ?? "") : ""}</span>
                <span className="log-msg">{l.message}</span>
              </div>
            );
          })}
        </div>
      ))}
      {log.data && all.length === 0 && <span className="muted">Nothing logged yet.</span>}
    </div>
  );
  if (folded)
    return (
      <details className="panel log-panel folded" aria-label="Log">
        <summary>
          <h3>Log</h3>
          <span className="small muted">
            {all.length} lines{problems > 0 ? ` · ${problems} ${problems === 1 ? "problem" : "problems"}` : ""}
          </span>
        </summary>
        {tools}
        {body}
      </details>
    );
  return (
    <section className={compact ? "panel log-panel compact" : "panel log-panel"} aria-label="Log">
      <div className="panel-head">
        <h3>{compact ? "What happened" : "Log"}</h3>
        {tools}
      </div>
      {body}
    </section>
  );
}

/** What's rarely needed: the run's data and the error's stack (a one-line preview each, expandable & copied whole). */
function More({ run: r }: { run: RunDetail }) {
  const operator = useIsOperator();
  return (
    <section className="more" aria-label="More about this run">
      {r.result !== null && <DataRow title="Result" value={r.result} />}
      {!operator && (
        <>
          <DataRow title="Input" value={r.input} />
          <DataRow title="State" value={r.state} hint="Saved after the last finished step" />
          {r.error?.stack && <DataRow title="Error" value={r.error.stack} preview={r.error.message} />}
        </>
      )}
      <Link className="small more-link" to="/runs" search={{ automation: r.automation, profile: r.profile }}>
        Other runs of {r.automation} on {r.profile}
      </Link>
    </section>
  );
}

/** One piece of data: its name, an expandable one-line preview, and a button that copies all of it. */
function DataRow({ title, value, hint, preview }: { title: string; value: unknown; hint?: string; preview?: string }) {
  const [expanded, setExpanded] = useState(false);
  const empty = value === null || value === undefined;
  const full = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const line = preview ?? (typeof value === "string" ? value : JSON.stringify(value));
  return (
    <div className="data-row" title={hint}>
      <div className="data-row-head">
        <span className="data-name">{title}</span>
        {empty ? (
          <span className="muted small">none</span>
        ) : (
          <button
            type="button"
            className="data-preview-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? `Collapse ${title.toLowerCase()}` : `Expand ${title.toLowerCase()}`}
          >
            <code className="data-preview">{line}</code>
          </button>
        )}
        {!empty && <CopyButton text={full} label={`Copy the ${title.toLowerCase()}`} withWord />}
      </div>
      {!empty && expanded && <pre className="block data-expanded">{full}</pre>}
    </div>
  );
}

/** Abbreviated duration with a full-words screen-reader label (no `aria-label` on a plain span). */
function DurationText({ ms, className = "num" }: { ms: number; className?: string }) {
  return (
    <>
      <span className={className} aria-hidden="true">
        {formatDurationMs(ms)}
      </span>
      <span className="sr-only">{formatDurationMsLong(ms)}</span>
    </>
  );
}

const OUTCOME_WORDS: Record<string, string> = {
  resumed: "resumed",
  released: "released",
  expired: "expired",
  taken: "taken over",
  parked: "parked",
  stopped: "stopped",
};

/** Time spent in each state and who controlled the run, below the main view and above More. */
function RunStatsPanel({ run: r }: { run: RunDetail }) {
  const unfinished = isUnfinishedRun(r.status);
  const openSpan = r.stats?.spans.find((s) => s.endedAt === null) ?? null;
  const now = useNow(openSpan ? 1000 : null);

  if (r.stats === null) {
    return (
      <section className="panel run-stats" aria-label="Time and control">
        <div className="panel-head">
          <h3>Time and control</h3>
        </div>
        <p className="small muted">Not recorded for this run.</p>
      </section>
    );
  }

  if (r.status === "queued" && r.stats.spans.length === 0) {
    return (
      <section className="panel run-stats" aria-label="Time and control">
        <div className="panel-head">
          <h3>Time and control</h3>
        </div>
        <p className="small muted">Not started yet.</p>
      </section>
    );
  }

  const openExtra = openSpan ? Math.max(0, now - Date.parse(openSpan.startedAt)) : 0;
  const runningMs = r.stats.totals.runningMs + (openSpan?.kind === "running" ? openExtra : 0);
  const waitingMs = r.stats.totals.waitingMs + (openSpan?.kind === "waiting" ? openExtra : 0);
  const controlledMs = r.stats.totals.controlledMs + (openSpan?.kind === "controlled" ? openExtra : 0);
  const restingMs = r.stats.totals.restingMs + (openSpan?.kind === "resting" ? openExtra : 0);
  const totalMs = runningMs + waitingMs + controlledMs + restingMs;

  const buckets: { label: string; ms: number; show: boolean }[] = [
    { label: "Running", ms: runningMs, show: true },
    { label: "Waiting", ms: waitingMs, show: waitingMs > 0 || openSpan?.kind === "waiting" },
    { label: "Controlled", ms: controlledMs, show: controlledMs > 0 || openSpan?.kind === "controlled" },
    { label: "Resting", ms: restingMs, show: restingMs > 0 || openSpan?.kind === "resting" },
  ];

  const takeovers = r.stats.spans.filter((s) => s.kind === "controlled");

  return (
    <section className="panel run-stats" aria-label="Time and control">
      <div className="panel-head">
        <h3>Time and control</h3>
        <span className="small muted num">
          {unfinished ? (
            "In progress"
          ) : (
            <>
              Total <DurationText ms={totalMs} />
            </>
          )}
        </span>
      </div>
      <dl className="run-stats-times">
        {buckets
          .filter((b) => b.show)
          .map((b) => (
            <div key={b.label} className="run-stats-time">
              <dt>{b.label}</dt>
              <dd className="run-stats-val">
                <DurationText ms={b.ms} className="num fg" />
              </dd>
            </div>
          ))}
      </dl>
      {takeovers.length === 0 ? (
        <p className="small muted">{r.status === "done" ? "No takeovers — finished without help." : "No takeovers."}</p>
      ) : (
        <ul className="run-takeovers" aria-label="Takeovers">
          {takeovers.map((s) => {
            const spanMs = Math.max(0, (s.endedAt ? Date.parse(s.endedAt) : now) - Date.parse(s.startedAt));
            const role = s.via === "web" ? "Person" : "Agent";
            const viaLabel = s.via === "cli" ? "CLI" : (s.via ?? "");
            const outcomeText = s.endedAt === null ? "in control now" : (OUTCOME_WORDS[s.outcome ?? ""] ?? s.outcome ?? "");
            return (
              <li key={`${s.startedAt}-${s.name ?? ""}`}>
                <span className="mini-tag">{role}</span>
                <span className="run-controller-name" title={s.name ?? undefined}>
                  {s.name ?? "Unknown"}
                </span>
                {viaLabel && (
                  <span className="small muted">
                    <span aria-hidden="true">· </span>
                    <span className="sr-only">via </span>
                    {viaLabel}
                  </span>
                )}
                <span className="run-takeover-meta">
                  <DurationText ms={spanMs} className="num" />
                  {outcomeText && (
                    <span className="small muted">
                      <span aria-hidden="true"> · </span>
                      {outcomeText}
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
