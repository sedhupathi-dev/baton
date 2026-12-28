import type { Event } from "@baton/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { api, keys } from "../api.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TableSkeleton } from "../components/Skeleton.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone } from "../format.ts";

type Category = "all" | "run" | "browser" | "profile" | "other";

const CATEGORIES: readonly { id: Category; label: string }[] = [
  { id: "all", label: "All" },
  { id: "run", label: "Runs" },
  { id: "browser", label: "Browsers" },
  { id: "profile", label: "Profiles & groups" },
  { id: "other", label: "Other" },
];

function eventCategory(type: string): Exclude<Category, "all"> {
  if (type.startsWith("run.")) return "run";
  if (type.startsWith("browser.")) return "browser";
  if (type.startsWith("profile.") || type.startsWith("group.")) return "profile";
  return "other";
}

function eventTone(type: string): string {
  if (type.endsWith(".failed") || type.endsWith(".error")) return "bad";
  if (type.endsWith(".needs_takeover") || type.endsWith(".gone") || type.endsWith(".parked")) return "warn";
  if (type.endsWith(".done") || type.endsWith(".resumed")) return "ok";
  if (type.endsWith(".started") || type.endsWith(".opened")) return "open";
  return "";
}

function formatDataValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function EventSubject({ event }: { event: Event }) {
  if (!event.subject) return <span className="muted">—</span>;
  if (event.type.startsWith("run.")) {
    return (
      <Link className="mono" to="/runs/$id" params={{ id: event.subject }}>
        {event.subject}
      </Link>
    );
  }
  if (event.type.startsWith("browser.") || event.type.startsWith("profile.")) {
    return (
      <Link className="profile-chip" to="/profiles/$name" params={{ name: event.subject }}>
        {event.subject}
      </Link>
    );
  }
  if (event.type.startsWith("group.")) {
    return (
      <Link className="profile-chip" to="/groups/$name" params={{ name: event.subject }}>
        {event.subject}
      </Link>
    );
  }
  return <span className="mono small">{event.subject}</span>;
}

export function EventsPage() {
  const now = useNow(15_000);
  const [category, setCategory] = useState<Category>("all");
  const [query, setQuery] = useState("");
  const events = useQuery({
    queryKey: keys.events,
    queryFn: () => api.call("events.list", { query: { limit: 1000 } }),
    refetchInterval: 5000,
  });

  const all = useMemo(() => [...(events.data ?? [])].reverse(), [events.data]);
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      all.filter((e) => {
        if (category !== "all" && eventCategory(e.type) !== category) return false;
        if (!needle) return true;
        if (e.type.toLowerCase().includes(needle)) return true;
        if (e.subject?.toLowerCase().includes(needle)) return true;
        return Object.entries(e.data).some(([k, v]) => `${k} ${formatDataValue(v)}`.toLowerCase().includes(needle));
      }),
    [all, category, needle],
  );

  const hasFilter = category !== "all" || needle !== "";

  return (
    <div className="page page-wide">
      <PageHeader
        title="Events"
        subtitle={
          <>
            <span className="live-dot" aria-hidden="true" />
            What happened, newest first. Updates every few seconds.
          </>
        }
        actions={
          events.data ? (
            <span className="muted small num">
              {hasFilter ? `${filtered.length} of ${all.length}` : `${all.length}`} {all.length === 1 ? "event" : "events"}
            </span>
          ) : undefined
        }
      />

      <div className="filter-toolbar">
        <div className="status-tabs" role="tablist" aria-label="Event category">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={category === c.id}
              className={`status-tab${category === c.id ? " active" : ""}`}
              onClick={() => setCategory(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>

        <div className="row">
          <div className="search-field">
            <Icon name="search" size={14} className="search-icon" />
            <input
              type="search"
              aria-label="Filter events"
              placeholder="Search type, subject, or details…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {hasFilter && (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => {
                setCategory("all");
                setQuery("");
              }}
            >
              <Icon name="cross" size={13} />
              Clear
            </button>
          )}
        </div>
      </div>

      <ErrorBox error={events.error} />

      {events.isLoading && !events.data && <TableSkeleton rows={5} label="Loading events" />}

      {events.data && filtered.length === 0 && (
        <EmptyState
          icon="events"
          title={hasFilter ? "No events match your filter" : "No events yet"}
          description={
            hasFilter
              ? "Try clearing the search query or switching category."
              : "Server activity will appear here as runs and browsers change state."
          }
          action={
            hasFilter ? (
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setCategory("all");
                  setQuery("");
                }}
              >
                Clear filters
              </button>
            ) : undefined
          }
        />
      )}

      {filtered.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Event</th>
                <th>Subject</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e) => {
                const entries = Object.entries(e.data);
                const tone = eventTone(e.type);
                return (
                  <tr key={e.id}>
                    <td className="small" style={{ whiteSpace: "nowrap" }}>
                      <Tooltip label={ago(e.at, now)}>{exactTimeWithZone(e.at)}</Tooltip>
                    </td>
                    <td>
                      <span className={`pill mono${tone ? ` ${tone}` : ""}`}>{e.type}</span>
                    </td>
                    <td>
                      <EventSubject event={e} />
                    </td>
                    <td>
                      {entries.length > 0 ? (
                        <div className="kv-list">
                          {entries.map(([k, v]) => {
                            const formatted = formatDataValue(v);
                            return (
                              <span key={k} className="kv-chip" title={`${k}: ${formatted}`}>
                                <span className="kv-key">{k}=</span>
                                <span>{formatted}</span>
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="muted small">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
