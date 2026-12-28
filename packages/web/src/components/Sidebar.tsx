import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, keys } from "../api.ts";
import { PAGES, useCan } from "../roles.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Logo } from "./Logo.tsx";

type Page = "/automations" | "/profiles" | "/events" | "/trash" | "/settings";

function isSectionActive(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

function NavLink({
  to,
  icon,
  active,
  onNavigate,
  children,
}: {
  to: Page;
  icon: IconName;
  active: boolean;
  onNavigate: () => void;
  children: ReactNode;
}) {
  return (
    <Link to={to} className="nav-link" data-status={active ? "active" : undefined} onClick={onNavigate}>
      <Icon name={icon} />
      <span className="nav-label">{children}</span>
    </Link>
  );
}

/** A count next to a nav link; `tone` "attention" when it needs someone. */
function Badge({ count, tone, title }: { count: number; tone: "attention" | "quiet" | "muted"; title: string }) {
  if (count <= 0) return null;
  return (
    <span className={`nav-badge ${tone}`} title={`${count} ${title}`}>
      {count}
      <span className="sr-only"> {title}</span>
    </span>
  );
}

/** The main navigation: desktop rail + responsive mobile header & drawer. */
export function Sidebar() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const prevPath = useRef(pathname);
  const can = useCan();
  const status = useQuery({ queryKey: keys.status, queryFn: () => api.call("status"), refetchInterval: 5_000 });
  const runs = status.data?.runs;
  const browsers = status.data?.browsers;
  const waitingTotal = (runs?.queued ?? 0) + (runs?.resting ?? 0);

  // Close the mobile drawer on navigation (including browser back/forward) or Escape.
  useEffect(() => {
    if (prevPath.current !== pathname) {
      prevPath.current = pathname;
      setDrawerOpen(false);
    }
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  const close = () => setDrawerOpen(false);

  return (
    <div className="side-shell">
      <header className="mobile-bar">
        <div className="mobile-bar-left">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            aria-controls="main-nav"
            onClick={() => setDrawerOpen(true)}
          >
            <Icon name="menu" size={18} />
          </button>
          <Link to="/runs" search={{}} className="brand mobile-brand">
            <Logo />
          </Link>
        </div>
        <div className="mobile-bar-status">
          {runs && runs.needsTakeover > 0 && (
            <Link
              to="/runs"
              search={{ status: "needs_takeover" }}
              className="mobile-pill attention"
              aria-label={`${runs.needsTakeover} runs need takeover`}
            >
              <Icon name="hand" size={13} />
              <span className="num">{runs.needsTakeover}</span>
            </Link>
          )}
          {runs && runs.running > 0 && (
            <Link to="/runs" search={{ status: "running" }} className="mobile-pill quiet" aria-label={`${runs.running} running`}>
              <span className="pulse-dot" aria-hidden="true" />
              <span className="num">{runs.running}</span>
            </Link>
          )}
          {browsers && can(PAGES.profiles) && (
            <Link
              to="/profiles"
              className={`mobile-pill ${browsers.open > browsers.max ? "attention" : "neutral"}`}
              title={`${browsers.open} of ${browsers.max} browsers open`}
              aria-label={`${browsers.open} of ${browsers.max} browsers open`}
            >
              <Icon name="browser" size={13} />
              <span className="num">
                {browsers.open}/{browsers.max}
              </span>
            </Link>
          )}
        </div>
      </header>

      {drawerOpen && <div className="side-backdrop" aria-hidden="true" onClick={close} />}

      <nav id="main-nav" className={`side${drawerOpen ? " open" : ""}`} aria-label="Main">
        <div className="side-top">
          <Link to="/runs" search={{}} className="brand" onClick={close}>
            <Logo />
          </Link>
          <button type="button" className="icon-btn side-close" aria-label="Close navigation" onClick={close}>
            <Icon name="cross" size={16} />
          </button>
        </div>

        <div className="nav-section">
          <span className="nav-heading">Work</span>
          <Link
            to="/runs"
            search={{}}
            className="nav-link"
            data-status={isSectionActive(pathname, "/runs") ? "active" : undefined}
            onClick={close}
          >
            <Icon name="runs" />
            <span className="nav-label">Runs</span>
            <span className="nav-badges">
              {runs && runs.needsTakeover > 0 && <Badge count={runs.needsTakeover} tone="attention" title="need takeover" />}
              {runs && runs.running > 0 && <Badge count={runs.running} tone="quiet" title="running" />}
              {runs && runs.needsTakeover === 0 && runs.running === 0 && waitingTotal > 0 && (
                <Badge count={waitingTotal} tone="muted" title="queued or resting" />
              )}
            </span>
          </Link>
          {can(PAGES.automations) && (
            <NavLink to="/automations" icon="automations" active={isSectionActive(pathname, "/automations")} onNavigate={close}>
              Automations
            </NavLink>
          )}
          {can(PAGES.profiles) && (
            <NavLink
              to="/profiles"
              icon="profiles"
              active={isSectionActive(pathname, "/profiles") || isSectionActive(pathname, "/groups")}
              onNavigate={close}
            >
              Profiles
            </NavLink>
          )}
        </div>

        {(can(PAGES.events) || can(PAGES.trash) || can(PAGES.settings)) && (
          <div className="nav-section">
            <span className="nav-heading">Server</span>
            {can(PAGES.events) && (
              <NavLink to="/events" icon="events" active={isSectionActive(pathname, "/events")} onNavigate={close}>
                Events
              </NavLink>
            )}
            {can(PAGES.trash) && (
              <NavLink to="/trash" icon="trash" active={isSectionActive(pathname, "/trash")} onNavigate={close}>
                Trash
              </NavLink>
            )}
            {can(PAGES.settings) && (
              <NavLink to="/settings" icon="settings" active={isSectionActive(pathname, "/settings")} onNavigate={close}>
                Settings
              </NavLink>
            )}
          </div>
        )}

        <div className="side-foot">
          {runs && waitingTotal > 0 && (
            <div className="side-queue">
              {runs.queued > 0 && (
                <Link to="/runs" search={{ status: "queued" }} className="side-queue-chip" onClick={close}>
                  <span className="num">{runs.queued}</span> queued
                </Link>
              )}
              {runs.resting > 0 && (
                <Link to="/runs" search={{ status: "resting" }} className="side-queue-chip" onClick={close}>
                  <span className="num">{runs.resting}</span> resting
                </Link>
              )}
            </div>
          )}
          {browsers && can(PAGES.profiles) && (
            <Link to="/profiles" className="side-meter-card" title={`${browsers.open} of ${browsers.max} browsers open`} onClick={close}>
              <div className="side-meter-head">
                <span>Browsers</span>
                <span className={`num side-meter-val${browsers.open > browsers.max ? " over" : ""}`}>
                  {browsers.open}/{browsers.max}
                </span>
              </div>
              <span className="side-meter-bar" aria-hidden="true">
                <span
                  className={browsers.open > browsers.max ? "over" : ""}
                  style={{ width: `${Math.min(100, (browsers.open / Math.max(1, browsers.max)) * 100)}%` }}
                />
              </span>
            </Link>
          )}
          <AccountMenu />
          {status.data && <span className="muted small side-version">v{status.data.version}</span>}
        </div>
      </nav>
    </div>
  );
}
