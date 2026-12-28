import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { api, keys } from "../api.ts";
import { BackButton } from "../components/BackButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorBox } from "../components/ErrorBox.tsx";
import { Icon } from "../components/Icon.tsx";
import { ProfileLink } from "../components/ProfileLink.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { useOpenBrowser } from "../components/useOpenBrowser.tsx";
import { useNow } from "../components/When.tsx";
import { ago, exactTimeWithZone } from "../format.ts";
import { LiveView } from "../live/LiveView.tsx";
import { useCan, useIsOperator } from "../roles.ts";

export function LivePage({ name, hold }: { name: string; hold: string | undefined }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const opener = useOpenBrowser();
  const can = useCan();
  // An operator sees one run's tabs, and nothing about the profile or the browser itself.
  const operator = useIsOperator();
  const profile = useQuery({
    enabled: can("profiles.get"),
    queryKey: keys.profile(name),
    queryFn: () => api.call("profiles.get", { params: { name } }),
    refetchInterval: 15_000,
  });
  const settings = useQuery({ queryKey: keys.settings, queryFn: () => api.call("settings.get"), enabled: can("settings.get") });
  const close = useMutation({
    mutationFn: () => api.call("browser.close", { params: { name } }),
    onSettled: async () => {
      await queries.invalidateQueries({ queryKey: keys.profiles });
      await queries.invalidateQueries({ queryKey: keys.status });
      await navigate({ to: "/profiles/$name", params: { name } });
    },
  });
  const browser = profile.data?.browser;

  return (
    <div className="page live-page">
      <header className="live-header">
        <div className="live-header-left">
          {operator ? (
            <BackButton to="/runs" search={{}} label="Back to the run" />
          ) : (
            <BackButton to="/profiles/$name" params={{ name }} label={`Back to ${name}`} />
          )}
          <h1>
            <ProfileLink className="title-link" name={name} />
            {!operator && (
              <span className={`pill ${browser ? (browser.overLimit ? "warn" : "open") : ""}`}>
                {browser ? (browser.overLimit ? "over limit" : "open") : "closed"}
              </span>
            )}
          </h1>
        </div>
        <div className="row">
          {browser && (
            <span className="muted small">
              Opened <Tooltip label={ago(browser.openedAt, now)}>{exactTimeWithZone(browser.openedAt)}</Tooltip>
              {settings.data && ` · idle close ${settings.data.effective.manualIdleMin} min`}
            </span>
          )}
          {can("browser.close") && (
            <button type="button" className="btn small" onClick={() => close.mutate()} disabled={!browser || close.isPending}>
              {close.isPending ? "Closing…" : "Close browser"}
            </button>
          )}
        </div>
      </header>

      <ErrorBox error={profile.error ?? close.error ?? opener.error} />

      {profile.data && !browser ? (
        <EmptyState
          icon="browser"
          title={`The browser of ${name} is closed`}
          description="Open it again to interact with pages, or return to the profile settings."
          action={
            <div className="row">
              <button type="button" className="btn small primary" disabled={opener.pending} onClick={() => opener.open(name)}>
                <Icon name="browser" size={13} />
                Open browser
              </button>
              <Link className="btn small" to="/profiles/$name" params={{ name }}>
                Profile
              </Link>
            </div>
          }
        />
      ) : (
        <LiveView
          profile={name}
          hold={hold}
          limited={operator}
          frame={{
            title: name,
            back: () => void (operator ? navigate({ to: "/runs" }) : navigate({ to: "/profiles/$name", params: { name } })),
            backLabel: operator ? "Back to the runs" : "Back to profile",
            onGoToRun: (id) => void navigate({ to: "/runs/$id", params: { id } }),
            onCloseBrowser: can("browser.close") && browser ? () => close.mutate() : undefined,
            error: profile.error ?? close.error,
          }}
          onClosed={() => void queries.invalidateQueries({ queryKey: keys.profile(name) })}
        />
      )}
      {opener.dialog}
    </div>
  );
}
