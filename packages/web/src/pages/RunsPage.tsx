import { isActiveRun, type Run, RunStatus } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { z } from "zod";
import { api, keys } from "../api.ts";
import { readClaim } from "../claims.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { ProfileLink } from "../components/ProfileLink.tsx";
import { RunStatusPill, runPosition } from "../components/RunStatus.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { StartRunDialog } from "../components/StartRunDialog.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useNow } from "../components/When.tsx";
import { ago, duration, exactTimeWithZone, localDateTime } from "../format.ts";
import { useIsOperator } from "../roles.ts";

const HOUR_MS = 3_600_000;
/** How far back the list of ended and parked runs goes; runs under way are always shown. */
export const RUNS_PERIODS = {
  "1h": { label: "Last hour", ms: HOUR_MS },
  "24h": { label: "Last 24 hours", ms: 24 * HOUR_MS },
  "7d": { label: "Last 7 days", ms: 7 * 24 * HOUR_MS },
  "30d": { label: "Last 30 days", ms: 30 * 24 * HOUR_MS },
  all: { label: "All time", ms: null },
} as const satisfies Record<string, { label: string; ms: number | null }>;
export const RunsPeriod = z.enum(Object.keys(RUNS_PERIODS) as [keyof typeof RUNS_PERIODS, ...(keyof typeof RUNS_PERIODS)[]]);
export type RunsPeriod = z.infer<typeof RunsPeriod>;
const DEFAULT_PERIOD: RunsPeriod = "24h";
const PAGE_SIZE = 50;
const REFRESH_MS = 3000;

export const RunsSearch = z.object({
  status: RunStatus.optional(),
  profile: z.string().optional(),
  automation: z.string().optional(),
  /** Ended and parked runs from this far back (default: the last 24 hours). */
  period: RunsPeriod.optional(),
  /** The page of ended runs after this run id. */
  before: z.string().optional(),
});
export type RunsSearch = z.infer<typeof RunsSearch>;

const STATUS_TABS: readonly { value: RunStatus | ""; label: string; tone?: "warn" | "open" | "ok" | "bad" }[] = [
  { value: "", label: "All" },
  { value: "needs_takeover", label: "Needs takeover", tone: "warn" },
  { value: "running", label: "Running", tone: "open" },
  { value: "queued", label: "Queued" },
  { value: "resting", label: "Resting" },
  { value: "parked", label: "Parked" },
  { value: "done", label: "Done", tone: "ok" },
  { value: "failed", label: "Failed", tone: "bad" },
  { value: "stopped", label: "Stopped" },
];

type PendingAction = { id: string; kind: "stop" | "resume" | "again" } | null;

export function RunsPage({ search }: { search: RunsSearch }) {
  const navigate = useNavigate();
  const queries = useQueryClient();
  const now = useNow(15_000);
  const [starting, setStarting] = useState(false);
  const [pending, setPending] = useState<PendingAction>(null);
  const [restarted, setRestarted] = useState<{ id: string; automation: string; profile: string } | null>(null);
  // The cursors of the pages before this one, so "Newer" can go back; a page opened by link starts over.
  const [newer, setNewer] = useState<(string | undefined)[]>([]);
  const { status, profile, automation, before } = search;
  const period = search.period ?? DEFAULT_PERIOD;
  const filter = { ...(profile ? { profile } : {}), ...(automation ? { automation } : {}) };
  const showActive = !status || isActiveRun(status);
  const showEnded = !status || !isActiveRun(status);

  const statusSummary = useQuery({
    queryKey: keys.status,
    queryFn: () => api.call("status"),
    refetchInterval: 5_000,
  });
  const profilesQuery = useQuery({
    queryKey: keys.profiles,
    queryFn: () => api.call("profiles.list"),
  });
  const automationsQuery = useQuery({
    queryKey: keys.automations,
    queryFn: () => api.call("automations.list"),
  });

  const active = useQuery({
    queryKey: [...keys.runs, "active", filter, status],
    queryFn: async () =>
      (await api.call("runs.list", { query: { ...filter, ...(status ? { status } : { active: true }), limit: 500 } })).runs,
    refetchInterval: REFRESH_MS,
    enabled: showActive,
  });
  const ended = useQuery({
    queryKey: [...keys.runs, "ended", filter, status, period, before],
    queryFn: () => {
      const ms = RUNS_PERIODS[period].ms;
      return api.call("runs.list", {
        query: {
          ...filter,
          ...(status ? { status } : { active: false }),
          ...(ms === null ? {} : { since: new Date(Date.now() - ms).toISOString() }),
          ...(before ? { before } : {}),
          limit: PAGE_SIZE,
        },
      });
    },
    refetchInterval: REFRESH_MS,
    enabled: showEnded,
  });

  const invalidate = async () => {
    await Promise.all([queries.invalidateQueries({ queryKey: keys.runs }), queries.invalidateQueries({ queryKey: keys.status })]);
  };

  const stopRun = useMutation({
    mutationFn: async (id: string) => {
      setPending({ id, kind: "stop" });
      return api.call("runs.stop", { params: { id } });
    },
    onSuccess: invalidate,
    onSettled: () => setPending(null),
  });

  const resumeRun = useMutation({
    mutationFn: async (id: string) => {
      setPending({ id, kind: "resume" });
      return api.call("runs.resume", { params: { id }, body: {} });
    },
    onSuccess: invalidate,
    onSettled: () => setPending(null),
  });

  const runAgain = useMutation({
    mutationFn: async (r: Run) => {
      setPending({ id: r.id, kind: "again" });
      // By run id: the server keeps the input, whose sensitive values it never sends out.
      return api.call("runs.start", { body: { automation: r.automation, profile: r.profile, inputFrom: r.id } });
    },
    onSuccess: async (next) => {
      setRestarted({ id: next.id, automation: next.automation, profile: next.profile });
      await invalidate();
    },
    onSettled: () => setPending(null),
  });

  const go = (next: Partial<RunsSearch>) => void navigate({ to: "/runs", search: { ...search, before: undefined, ...next } });
  const filterBy = (value: string) => {
    const parsed = RunStatus.safeParse(value);
    setNewer([]);
    go({ status: parsed.success ? parsed.data : undefined });
  };
  const filterProfile = (value: string) => {
    setNewer([]);
    go({ profile: value || undefined });
  };
  const filterAutomation = (value: string) => {
    setNewer([]);
    go({ automation: value || undefined });
  };
  const choosePeriod = (value: string) => {
    const parsed = RunsPeriod.safeParse(value);
    setNewer([]);
    go({ period: parsed.success && parsed.data !== DEFAULT_PERIOD ? parsed.data : undefined });
  };
  const clearFilters = () => {
    setNewer([]);
    void navigate({ to: "/runs", search: period !== DEFAULT_PERIOD ? { period } : {} });
  };

  const endedRuns = ended.data?.runs;
  const next = ended.data?.next ?? null;
  const older = () => {
    if (!next) return;
    setNewer([...newer, before]);
    go({ before: next });
  };
  const newerPage = () => {
    setNewer(newer.slice(0, -1));
    go({ before: newer.at(-1) });
  };
  const firstShown = (before ? newer.length : 0) * PAGE_SIZE + 1;

  const activeRuns = active.data ? sortActive(active.data) : undefined;
  const showSpotlight = showActive && (!status || status === "needs_takeover");
  const takeoverRuns = showSpotlight && activeRuns ? activeRuns.filter((r) => r.status === "needs_takeover") : [];
  const queueRuns = activeRuns ? (showSpotlight ? activeRuns.filter((r) => r.status !== "needs_takeover") : activeRuns) : undefined;

  const summary = statusSummary.data?.runs;
  const hasScopedFilter = Boolean(profile || automation);
  const hasAnyFilter = Boolean(status || profile || automation);
  const tabCount = (tab: RunStatus | ""): number | null => {
    if (hasScopedFilter || !summary) return null;
    switch (tab) {
      case "":
        return summary.needsTakeover + summary.running + summary.queued + summary.resting;
      case "needs_takeover":
        return summary.needsTakeover;
      case "running":
        return summary.running;
      case "queued":
        return summary.queued;
      case "resting":
        return summary.resting;
      default:
        return null;
    }
  };

  const profileNames = uniqueSorted([...(profilesQuery.data?.map((p) => p.name) ?? []), ...(profile ? [profile] : [])]);
  const automationNames = uniqueSorted([...(automationsQuery.data?.map((a) => a.name) ?? []), ...(automation ? [automation] : [])]);

  const actions = {
    pending,
    onStop: (id: string) => stopRun.mutate(id),
    onResume: (id: string) => resumeRun.mutate(id),
    onAgain: (r: Run) => runAgain.mutate(r),
  };

  return (
    <div className="page page-wide">
      <PageHeader
        title="Runs"
        subtitle="Monitor active runs, handle takeovers, and inspect run history."
        actions={
          <button type="button" className="btn primary" onClick={() => setStarting(true)}>
            <Icon name="play" size={14} />
            Start a run
          </button>
        }
      />

      <div className="runs-toolbar">
        <div className="status-tabs" role="tablist" aria-label="Status">
          {STATUS_TABS.map((t) => {
            const selected = (status ?? "") === t.value;
            const count = tabCount(t.value);
            return (
              <button
                key={t.value || "all"}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`status-tab${selected ? " active" : ""}${t.tone ? ` tone-${t.tone}` : ""}`}
                onClick={() => filterBy(t.value)}
              >
                <span>{t.label}</span>
                {count !== null && count > 0 && <span className="tab-count num">{count}</span>}
              </button>
            );
          })}
        </div>

        <div className="runs-filters">
          <label className="filter-control">
            <span className="sr-only">Profile</span>
            <select aria-label="Profile" value={profile ?? ""} onChange={(e) => filterProfile(e.target.value)}>
              <option value="">All profiles</option>
              {profileNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-control">
            <span className="sr-only">Automation</span>
            <select aria-label="Automation" value={automation ?? ""} onChange={(e) => filterAutomation(e.target.value)}>
              <option value="">All automations</option>
              {automationNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {hasAnyFilter && (
            <button type="button" className="btn small ghost" onClick={clearFilters}>
              <Icon name="cross" size={13} />
              Clear filters
            </button>
          )}
        </div>
      </div>

      <ErrorBox error={stopRun.error ?? resumeRun.error ?? runAgain.error} />

      {restarted && (
        <div className="banner ok" role="status">
          <span>
            Started <b>{restarted.automation}</b> on <b>{restarted.profile}</b>.
          </span>
          <div className="row">
            <Link className="btn small" to="/runs/$id" params={{ id: restarted.id }}>
              Open run
            </Link>
            <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setRestarted(null)}>
              <Icon name="cross" size={14} />
            </button>
          </div>
        </div>
      )}

      {showSpotlight && takeoverRuns.length > 0 && (
        <section className="section" aria-labelledby="runs-takeover">
          <div className="section-head">
            <div className="section-title-group">
              <h2 id="runs-takeover">
                Needs takeover <span className="count-pill warn num">{takeoverRuns.length}</span>
              </h2>
              <span className="muted small">Paused for human or agent attention</span>
            </div>
          </div>
          <div className="takeover-grid">
            {takeoverRuns.map((r) => (
              <TakeoverCard key={r.id} run={r} now={now} pending={pending} onStop={(id) => stopRun.mutate(id)} />
            ))}
          </div>
        </section>
      )}

      {showActive && !(status === "needs_takeover") && (
        <section className="section" aria-labelledby="runs-active">
          <div className="section-head">
            <div className="section-title-group">
              <h2 id="runs-active">
                {showSpotlight && takeoverRuns.length > 0 ? "Running & queued" : "Under way"}
                {queueRuns && queueRuns.length > 0 && <span className="count-pill num">{queueRuns.length}</span>}
              </h2>
            </div>
          </div>
          <ErrorBox error={active.error} />
          {active.isLoading && !activeRuns && <TableSkeleton rows={3} label="Loading runs" />}
          {queueRuns && queueRuns.length === 0 && takeoverRuns.length === 0 && (
            <EmptyState
              icon="runs"
              title={hasAnyFilter ? "No active runs match these filters" : "Nothing under way"}
              description={
                hasAnyFilter
                  ? "Try clearing your filters or inspect ended runs below."
                  : "Start a run from the button above, or queue one with `baton run`."
              }
              action={
                hasAnyFilter ? (
                  <button type="button" className="btn small" onClick={clearFilters}>
                    Clear filters
                  </button>
                ) : (
                  <button type="button" className="btn small primary" onClick={() => setStarting(true)}>
                    Start a run
                  </button>
                )
              }
            />
          )}
          {queueRuns && queueRuns.length > 0 && <RunsTable runs={queueRuns} mode="active" now={now} actions={actions} />}
        </section>
      )}

      {status === "needs_takeover" && !active.isLoading && takeoverRuns.length === 0 && !active.error && (
        <section className="section" aria-label="Needs takeover">
          <EmptyState
            icon="check"
            title="No runs need takeover"
            description={
              hasScopedFilter
                ? "Nothing matching this profile or automation is waiting for attention."
                : "All clear — nothing is waiting for human or agent attention."
            }
            action={
              hasAnyFilter ? (
                <button type="button" className="btn small" onClick={clearFilters}>
                  Show all runs
                </button>
              ) : undefined
            }
          />
        </section>
      )}

      {showEnded && (
        <section className="section" aria-labelledby="runs-ended">
          <div className="section-head">
            <div className="section-title-group">
              <h2 id="runs-ended">{status ? (STATUS_TABS.find((t) => t.value === status)?.label ?? "Runs") : "Ended & parked"}</h2>
              {ended.data && ended.data.total > 0 && <span className="count-pill num">{ended.data.total}</span>}
            </div>
            <label className="filter-control">
              <span className="sr-only">Period</span>
              <select aria-label="Period" value={period} onChange={(e) => choosePeriod(e.target.value)}>
                {Object.entries(RUNS_PERIODS).map(([value, p]) => (
                  <option key={value} value={value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <ErrorBox error={ended.error} />
          {ended.isLoading && !endedRuns && <TableSkeleton rows={4} label="Loading runs" />}
          {endedRuns && endedRuns.length === 0 && (
            <EmptyState
              icon="clock"
              title={before ? "No older runs on this page" : "No runs found"}
              description={
                before
                  ? "Use Newer to go back to recent runs."
                  : period === "all"
                    ? "No ended or parked runs yet."
                    : `No matching runs in the ${RUNS_PERIODS[period].label.toLowerCase()}.`
              }
              action={
                hasAnyFilter ? (
                  <button type="button" className="btn small" onClick={clearFilters}>
                    Clear filters
                  </button>
                ) : period !== "all" ? (
                  <button type="button" className="btn small" onClick={() => choosePeriod("all")}>
                    Show all time
                  </button>
                ) : undefined
              }
            />
          )}
          {endedRuns && endedRuns.length > 0 && <RunsTable runs={endedRuns} mode="ended" now={now} actions={actions} />}
          {(before || next) && (
            <div className="pager">
              <button type="button" className="btn small" disabled={!before} onClick={newerPage}>
                ← Newer
              </button>
              <span className="muted small num">
                {firstShown}–{firstShown + (endedRuns?.length ?? 1) - 1} of {ended.data?.total}
              </span>
              <button type="button" className="btn small" disabled={!next} onClick={older}>
                Older →
              </button>
            </div>
          )}
        </section>
      )}
      {starting && (
        <StartRunDialog onClose={() => setStarting(false)} {...(profile ? { profile } : {})} {...(automation ? { automation } : {})} />
      )}
    </div>
  );
}

/** Runs needing a person first, then running, then resting and queued; server returns newest first within each. */
const ACTIVE_ORDER: readonly RunStatus[] = ["needs_takeover", "running", "resting", "queued"];
const sortActive = (runs: Run[]) => [...runs].sort((a, b) => ACTIVE_ORDER.indexOf(a.status) - ACTIVE_ORDER.indexOf(b.status));

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function TakeoverCard({ run: r, now, pending, onStop }: { run: Run; now: number; pending: PendingAction; onStop: (id: string) => void }) {
  const stopping = pending?.id === r.id && pending.kind === "stop";
  const reason = r.reason ?? (r.atEnd ? "Finished all items; waiting for a final look" : "Stopped and waiting for takeover");
  const stamp = r.startedAt ?? r.createdAt;
  const operator = useIsOperator();
  return (
    <article className="takeover-card">
      <div className="takeover-card-top">
        <div className="takeover-card-title">
          <Link className="takeover-link" to="/runs/$id" params={{ id: r.id }}>
            {r.automation}
          </Link>
          <span className="muted light">on</span>
          <ProfileLink className="profile-chip" name={r.profile} />
        </div>
        {r.atEnd ? (
          <span className="pill ok">at end</span>
        ) : r.controller ? (
          <span className="pill open">
            held by {r.controller.via} · {r.controller.name}
          </span>
        ) : (
          <span className="pill warn">waiting</span>
        )}
      </div>

      <p className="takeover-reason" title={reason}>
        {reason}
      </p>

      <div className="takeover-meta small muted">
        {r.step && <span>step {r.step}</span>}
        {r.item && <ItemProgress item={r.item} compact />}
        <RunTimestamp iso={stamp} now={now} inline />
        <span className="mono">{r.id}</span>
      </div>

      <div className="takeover-actions">
        {(!operator || readClaim(r.id)) && (
          <Link className="btn primary small" to="/profiles/$name/live" params={{ name: r.profile }} search={{}}>
            <Icon name="browser" size={14} />
            View browser
          </Link>
        )}
        <Link className={operator && !readClaim(r.id) ? "btn primary small" : "btn small"} to="/runs/$id" params={{ id: r.id }}>
          Open run
        </Link>
        <button type="button" className="btn small ghost danger" disabled={pending?.id === r.id} onClick={() => onStop(r.id)}>
          <Icon name="stop" size={13} />
          {stopping ? "Stopping…" : "Stop"}
        </button>
      </div>
    </article>
  );
}

type TableActions = {
  pending: PendingAction;
  onStop: (id: string) => void;
  onResume: (id: string) => void;
  onAgain: (r: Run) => void;
};

function RunsTable({ runs, mode, now, actions }: { runs: Run[]; mode: "active" | "ended"; now: number; actions: TableActions }) {
  const nowIso = new Date(now).toISOString();
  const operator = useIsOperator();
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Profile</th>
            <th>Status</th>
            <th>{mode === "active" ? "Progress & details" : "Outcome & details"}</th>
            <th>{mode === "active" ? "Priority" : "Duration"}</th>
            <th>{mode === "active" ? "Started" : "Ended"}</th>
            <th className="col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const busy = actions.pending?.id === r.id;
            const kind = actions.pending?.id === r.id ? actions.pending.kind : null;
            const stamp = mode === "active" ? (r.startedAt ?? r.createdAt) : (r.endedAt ?? r.createdAt);
            const took = mode === "ended" ? duration(r.startedAt, r.endedAt) : r.startedAt ? duration(r.startedAt, nowIso) : null;
            return (
              <tr key={r.id} className={`link-row status-${r.status}`}>
                <td>
                  <div className="run-name-cell">
                    <Link className="row-link" to="/runs/$id" params={{ id: r.id }}>
                      {r.automation}
                    </Link>
                    {r.pace !== "normal" && <span className="mini-tag">{r.pace}</span>}
                    {r.handoverAtEnd && <span className="mini-tag">handover</span>}
                  </div>
                  <div className="mono small muted">{r.id}</div>
                </td>
                <td>
                  <ProfileLink className="profile-chip above-row-link" name={r.profile} />
                </td>
                <td>
                  <div className="status-cell">
                    <RunStatusPill status={r.status} />
                    {r.controller && (
                      <span className="small muted">
                        {r.controller.via} · {r.controller.name}
                      </span>
                    )}
                    {r.controlRequest && <span className="small muted">takeover ({r.controlRequest.when})</span>}
                  </div>
                </td>
                <td className="small details-cell">
                  <RunDetails run={r} mode={mode} />
                </td>
                <td className="num small">
                  {mode === "active" ? (
                    <span className={r.priority !== 0 ? "priority-badge" : "muted"}>{r.priority}</span>
                  ) : (
                    <span className="muted">{took ?? (r.startedAt ? "—" : "not started")}</span>
                  )}
                </td>
                <td className="small">
                  <RunTimestamp
                    iso={stamp}
                    now={now}
                    prefix={mode === "active" ? (r.startedAt ? "Started" : "Queued") : undefined}
                    extra={mode === "active" && took ? `running ${took}` : undefined}
                  />
                </td>
                <td className="col-actions">
                  <div className="row-actions above-row-link">
                    {r.status === "running" && !operator && (
                      <Link
                        className="btn small"
                        to="/profiles/$name/live"
                        params={{ name: r.profile }}
                        search={{}}
                        title="Open live browser"
                      >
                        <Icon name="browser" size={13} />
                        <span>Browser</span>
                      </Link>
                    )}
                    {r.status === "parked" && (
                      <button type="button" className="btn small" disabled={busy} onClick={() => actions.onResume(r.id)}>
                        <Icon name="play" size={12} />
                        {kind === "resume" ? "Resuming…" : "Resume"}
                      </button>
                    )}
                    {isActiveRun(r.status) || r.status === "parked" ? (
                      <button type="button" className="btn small ghost danger" disabled={busy} onClick={() => actions.onStop(r.id)}>
                        <Icon name="stop" size={12} />
                        {kind === "stop" ? "Stopping…" : "Stop"}
                      </button>
                    ) : (
                      <button type="button" className="btn small" disabled={busy} onClick={() => actions.onAgain(r)}>
                        <Icon name="reload" size={12} />
                        {kind === "again" ? "Starting…" : "Run again"}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RunDetails({ run: r, mode }: { run: Run; mode: "active" | "ended" }) {
  const note = r.reason ?? r.error?.message;
  if (mode === "active") {
    const waiting =
      r.status === "resting"
        ? `resting until ${localDateTime(r.notBefore)}`
        : r.status === "queued"
          ? (r.waitingFor ?? (r.notBefore ? `scheduled ${localDateTime(r.notBefore)}` : "waiting to start"))
          : r.waitingFor;
    return (
      <div className="run-details-stack">
        <div className="run-details-top">
          {r.step && <span className="step-label">{r.step}</span>}
          {!r.step && !r.item && !waiting && <span className="muted">—</span>}
          {r.item && <ItemProgress item={r.item} />}
        </div>
        {waiting && <span className="muted clamp-2">{waiting}</span>}
      </div>
    );
  }
  const pos = runPosition(r);
  return (
    <div className="run-details-stack">
      {note ? (
        <span className={`clamp-2${r.status === "failed" ? " text-bad" : ""}`} title={note}>
          {note}
        </span>
      ) : (
        <span>{r.status === "done" ? "Completed" : pos}</span>
      )}
      {(note || r.status === "done") && (r.step || r.item) && (
        <div className="run-details-top muted">
          {r.step && <span>at {r.step}</span>}
          {r.item && <ItemProgress item={r.item} compact />}
        </div>
      )}
    </div>
  );
}

function ItemProgress({ item, compact = false }: { item: NonNullable<Run["item"]>; compact?: boolean }) {
  const current = Math.min(item.index + 1, item.total);
  const pct = Math.min(100, Math.max(0, (current / Math.max(1, item.total)) * 100));
  return (
    <span className="item-progress">
      <span className="num muted">
        item {current}/{item.total}
      </span>
      {!compact && (
        <span className="mini-bar" aria-hidden="true">
          <span className="mini-bar-fill" style={{ width: `${pct}%` }} />
        </span>
      )}
    </span>
  );
}

function RunTimestamp({
  iso,
  now,
  prefix,
  extra,
  inline = false,
}: {
  iso: string | null;
  now: number;
  prefix?: string | undefined;
  extra?: string | undefined;
  inline?: boolean;
}) {
  if (!iso) return <span className="muted">—</span>;
  const rel = ago(iso, now);
  const full = exactTimeWithZone(iso);
  if (inline) {
    return <Tooltip label={rel}>{full}</Tooltip>;
  }
  return (
    <div className="time-stack">
      <div className="above-row-link">
        <Tooltip label={prefix ? `${prefix} ${rel}` : rel}>{full}</Tooltip>
      </div>
      {extra && <span className="muted time-sub">{extra}</span>}
    </div>
  );
}
