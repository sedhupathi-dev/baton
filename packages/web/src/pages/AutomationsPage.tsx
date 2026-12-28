import { type Automation, type AutomationStats, percentOf } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { CopyButton } from "../components/Copy.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { Modal } from "../components/Modal.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { StartRunDialog } from "../components/StartRunDialog.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone, formatDurationMs, formatDurationMsLong } from "../format.ts";

export function AutomationsPage() {
  const queries = useQueryClient();
  const now = useNow(30_000);
  const automations = useQuery({ queryKey: keys.automations, queryFn: () => api.call("automations.list") });
  const stats = useQuery({
    queryKey: keys.automationStats(30),
    queryFn: () => api.call("stats.automations", { query: { days: 30 } }),
  });
  const statsByName = new Map((stats.data?.automations ?? []).map((s) => [s.automation, s]));
  const [adding, setAdding] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const [reloading, setReloading] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const refresh = () => queries.invalidateQueries({ queryKey: keys.automations });

  const reload = useMutation({
    mutationFn: (name: string) => {
      setReloading(name);
      return api.call("automations.reload", { params: { name } });
    },
    onSettled: async () => {
      setReloading(null);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => {
      setRemoving(name);
      return api.call("automations.delete", { params: { name } });
    },
    onSuccess: refresh,
    onSettled: () => setRemoving(null),
  });

  return (
    <div className="page">
      <PageHeader
        title="Automations"
        subtitle="Files on the server's machine, registered by path. Each run loads the current file."
        actions={
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={14} />
            Add automation
          </button>
        }
      />

      {stats.isError && <p className="small muted">Couldn't load 30-day stats.</p>}

      <ErrorBox error={automations.error ?? reload.error ?? remove.error} />

      {automations.isLoading && !automations.data && <TableSkeleton rows={3} label="Loading automations" />}

      {automations.data && automations.data.length === 0 && (
        <EmptyState
          icon="automations"
          title="No automations yet."
          description="Register a TypeScript file that default-exports defineAutomation({ … }) using the button above."
        />
      )}

      <div className="stack">
        {(automations.data ?? []).map((a) => (
          <AutomationCard
            key={a.name}
            automation={a}
            stats={statsByName.get(a.name)}
            now={now}
            reloading={reloading === a.name}
            removing={removing === a.name}
            onStart={() => setStarting(a.name)}
            onReload={() => reload.mutate(a.name)}
            onRemove={() => remove.mutate(a.name)}
          />
        ))}
      </div>

      {adding && <AddAutomation onClose={() => setAdding(false)} onAdded={refresh} />}
      {starting && <StartRunDialog automation={starting} onClose={() => setStarting(null)} />}
    </div>
  );
}

function AutomationCard({
  automation: a,
  stats,
  now,
  reloading,
  removing,
  onStart,
  onReload,
  onRemove,
}: {
  automation: Automation;
  stats: AutomationStats | undefined;
  now: number;
  reloading: boolean;
  removing: boolean;
  onStart: () => void;
  onReload: () => void;
  onRemove: () => void;
}) {
  const hasMeta =
    a.info &&
    (a.info.screens.length > 0 || a.info.actions.length > 0 || a.info.hooks.length > 0 || a.info.pace !== "normal" || !a.info.networkRetry);

  return (
    <section className="card automation-card" aria-label={`Automation ${a.name}`}>
      <div className="card-head">
        <div className="title-block">
          <div className="row">
            <h2>{a.name}</h2>
            {a.info?.items && <span className="mini-tag">per item</span>}
            {a.info && a.info.pace !== "normal" && <span className="mini-tag">{a.info.pace} pace</span>}
            {a.error && <span className="pill bad">load error</span>}
          </div>
          {a.info?.describe && <span className="muted small">{a.info.describe}</span>}
        </div>
        <div className="row">
          <button type="button" className="btn small primary" disabled={!a.info} onClick={onStart}>
            <Icon name="play" size={12} />
            Start a run
          </button>
          <Link className="btn small" to="/runs" search={{ automation: a.name }}>
            Runs
          </Link>
          <button type="button" className="btn small" disabled={reloading} onClick={onReload}>
            <Icon name="reload" size={12} />
            {reloading ? "Reloading…" : "Reload"}
          </button>
          <button type="button" className="btn small ghost danger" disabled={removing} onClick={onRemove}>
            {removing ? "Removing…" : "Remove"}
          </button>
        </div>
      </div>

      <div className="automation-path small">
        <code title={a.path}>{a.path}</code>
        <CopyButton text={a.path} label={`Copy path for ${a.name}`} />
      </div>

      {a.error && (
        <div className="error" role="alert">
          {a.error}
        </div>
      )}

      {stats && <AutomationStatsStrip stats={stats} />}

      {a.info && a.info.steps.length > 0 && (
        <ol className="step-flow" aria-label="Steps">
          {a.info.steps.map((s, i) => (
            <li key={s.name} title={s.describe || undefined}>
              <span className="step-pill">
                <span className="step-pill-num">{i + 1}</span>
                <b>{s.name}</b>
                {s.once && <span className="pill warn">once</span>}
                {s.describe && <span className="muted small">{s.describe}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}

      {hasMeta && a.info && (
        <div className="automation-meta-grid">
          {a.info.screens.length > 0 && (
            <div className="automation-meta-row">
              <span className="automation-meta-label">Screens</span>
              <ul className="screens small" aria-label="Screens">
                {a.info.screens.map((x) => (
                  <li key={x.name} className="screen-item">
                    <code>{x.name}</code>
                    <span className={`pill ${x.kind === "close" ? "open" : "warn"}`}>{x.kind === "close" ? "close" : "hand over"}</span>
                    <span className="muted">
                      {x.describe}
                      {x.resumesWhenSolved ? " · resumes when solved" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {a.info.actions.length > 0 && (
            <div className="automation-meta-row">
              <span className="automation-meta-label">Actions</span>
              <div className="row">
                {a.info.actions.map((x) => (
                  <code key={x.name}>{x.name}</code>
                ))}
              </div>
            </div>
          )}
          {a.info.hooks.length > 0 && (
            <div className="automation-meta-row">
              <span className="automation-meta-label">Hooks</span>
              <span className="muted">{a.info.hooks.map((h) => `${h.on.join(", ")} → ${h.command ?? h.webhook}`).join(" · ")}</span>
            </div>
          )}
          {!a.info.networkRetry && (
            <div className="automation-meta-row">
              <span className="automation-meta-label">Network</span>
              <span className="muted">A dropped connection stops for a takeover.</span>
            </div>
          )}
        </div>
      )}

      <div className="automation-foot small muted">
        <span>{a.info?.items ? "Runs its steps once per item." : "Single-pass automation."}</span>
        <Tooltip label={`Read ${ago(a.loadedAt, now)}`}>{exactTimeWithZone(a.loadedAt)}</Tooltip>
      </div>
    </section>
  );
}

function formatDayMonth(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function DurationText({ ms }: { ms: number }) {
  return (
    <>
      <span className="num" aria-hidden="true">
        {formatDurationMs(ms)}
      </span>
      <span className="sr-only">{formatDurationMsLong(ms)}</span>
    </>
  );
}

function AutomationStatsStrip({ stats: s }: { stats: AutomationStats }) {
  const sinceDay = s.limited ? formatDayMonth(s.since) : null;
  const windowLabel = sinceDay ? `Since ${sinceDay}` : "Last 30 days";
  const groupLabel = sinceDay ? `Summary since ${sinceDay}` : "Last 30 days summary";
  const pct = s.finished > 0 ? percentOf(s.withoutHelp, s.finished) : 0;
  const hasTrouble = s.byPerson > 0 || s.byAgent > 0 || s.parked > 0 || s.failed > 0;

  return (
    // biome-ignore lint/a11y/useSemanticElements: read-only summary strip, not a form fieldset
    <div className="automation-stats" role="group" aria-label={groupLabel}>
      <span className="automation-stat">{windowLabel}</span>
      {s.recorded === 0 && s.unrecorded > 0 ? (
        <span className="automation-stat">Not recorded for older runs</span>
      ) : s.finished === 0 && !hasTrouble ? (
        <span className="automation-stat">No finished runs yet</span>
      ) : s.finished === 0 ? (
        <>
          <span className="automation-stat">
            <b className="fg num">0</b> finished
          </span>
          <span className="automation-stat">
            <b className="fg num">{s.byPerson.toLocaleString()}</b> <span className="sr-only">by a </span>person,{" "}
            <b className="fg num">{s.byAgent.toLocaleString()}</b> <span className="sr-only">by an </span>agent
          </span>
          {s.parked > 0 && (
            <span className="automation-stat">
              <b className="fg num">{s.parked.toLocaleString()}</b> parked
            </span>
          )}
          {s.failed > 0 && (
            <span className="automation-stat">
              <b className="fg num">{s.failed.toLocaleString()}</b> failed
            </span>
          )}
        </>
      ) : (
        <>
          <span className="automation-stat">
            <b className="fg num">{s.finished.toLocaleString()}</b> finished
          </span>
          <span className="automation-stat">
            <b className="fg num">{pct}%</b> without help
          </span>
          <span className="automation-stat">
            <b className="fg num">{s.byPerson.toLocaleString()}</b> <span className="sr-only">by a </span>person,{" "}
            <b className="fg num">{s.byAgent.toLocaleString()}</b> <span className="sr-only">by an </span>agent
          </span>
          {s.medianDurationMs !== null && (
            <span className="automation-stat">
              {s.finished === 1 ? "took " : "median "}
              <b className="fg">
                <DurationText ms={s.medianDurationMs} />
              </b>
            </span>
          )}
        </>
      )}
    </div>
  );
}

function AddAutomation({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [path, setPath] = useState("");
  const add = useMutation({
    mutationFn: () => api.call("automations.add", { body: { path: path.trim() } }),
    onSuccess: () => {
      onAdded();
      onClose();
    },
  });
  return (
    <Modal title="Add automation" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <label className="field">
          File path on the server
          <input
            id="automation-path"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/home/you/automations/upload-listing.ts"
            autoComplete="off"
          />
        </label>
        <span className="muted small">
          The file's default export must be <code>defineAutomation({"{ … }"})</code>.
        </span>
        <ErrorBox error={add.error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!path.trim() || add.isPending}>
            {add.isPending ? "Reading…" : "Add"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
