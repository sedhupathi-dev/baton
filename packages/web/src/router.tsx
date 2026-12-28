import { ApiError } from "@baton/shared";
import { createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { keys, queryClient } from "./api.ts";
import { Only } from "./components/Only.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { LicenceCallout } from "./components/users/LicenceCallout.tsx";
import { AutomationsPage } from "./pages/AutomationsPage.tsx";
import { EventsPage } from "./pages/EventsPage.tsx";
import { GroupPage } from "./pages/GroupsPages.tsx";
import { LinkPage } from "./pages/LinkPage.tsx";
import { LivePage } from "./pages/LivePage.tsx";
import { LoginPage } from "./pages/LoginPage.tsx";
import { ProfilePage } from "./pages/ProfilePage.tsx";
import { ProfilesPage } from "./pages/ProfilesPage.tsx";
import { RunPage } from "./pages/RunPage.tsx";
import { RunsPage, RunsSearch } from "./pages/RunsPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { TrashPage } from "./pages/TrashPage.tsx";
import { PAGES, sessionQuery } from "./roles.ts";

let postLoginHref: string | null = null;

/** Returns the path the user originally asked for before being sent to /login (once), or null. */
export function consumePostLoginHref(): string | null {
  const next = postLoginHref;
  postLoginHref = null;
  return next;
}

let signInNotice: string | null = null;

/** Why this browser was sent to the sign-in page, when the server said why (the licence ended). */
export const getSignInNotice = () => signInNotice;
export const clearSignInNotice = () => {
  signInNotice = null;
};

function Layout() {
  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        <LicenceCallout />
        <Outlet />
      </main>
    </div>
  );
}

const root = createRootRoute({ component: Outlet });

const login = createRoute({ getParentRoute: () => root, path: "/login", component: LoginPage });

/** A takeover link's page: for whoever has the link, signed in or not. */
const link = createRoute({ getParentRoute: () => root, path: "/link", component: LinkPage });

/** Everything except the sign-in page and a link's: signed-in devices only. */
const app = createRoute({
  getParentRoute: () => root,
  id: "app",
  component: Layout,
  beforeLoad: async ({ location }) => {
    const session = await queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) {
      if (location.pathname !== "/" && location.pathname !== "/login") postLoginHref = location.href;
      throw redirect({ to: "/login" });
    }
  },
});

const index = createRoute({ getParentRoute: () => app, path: "/", beforeLoad: () => redirect({ to: "/runs", search: {} }) });
const profiles = createRoute({
  getParentRoute: () => app,
  path: "/profiles",
  component: () => (
    <Only route={PAGES.profiles}>
      <ProfilesPage />
    </Only>
  ),
});
const profile = createRoute({
  getParentRoute: () => app,
  path: "/profiles/$name",
  component: function Profile() {
    const { name } = profile.useParams();
    return (
      <Only route={PAGES.profiles}>
        <ProfilePage name={name} />
      </Only>
    );
  },
});
const live = createRoute({
  getParentRoute: () => app,
  path: "/profiles/$name/live",
  validateSearch: z.object({ hold: z.string().optional() }),
  component: function Live() {
    return <LivePage name={live.useParams().name} hold={live.useSearch().hold} />;
  },
});
const groups = createRoute({ getParentRoute: () => app, path: "/groups", beforeLoad: () => redirect({ to: "/profiles" }) });
const group = createRoute({
  getParentRoute: () => app,
  path: "/groups/$name",
  component: function Group() {
    const { name } = group.useParams();
    return (
      <Only route={PAGES.profiles}>
        <GroupPage name={name} />
      </Only>
    );
  },
});
const runs = createRoute({
  getParentRoute: () => app,
  path: "/runs",
  validateSearch: RunsSearch,
  component: function Runs() {
    return <RunsPage search={runs.useSearch()} />;
  },
});
const run = createRoute({
  getParentRoute: () => app,
  path: "/runs/$id",
  component: function Run() {
    return <RunPage id={run.useParams().id} />;
  },
});
const automations = createRoute({
  getParentRoute: () => app,
  path: "/automations",
  component: () => (
    <Only route={PAGES.automations}>
      <AutomationsPage />
    </Only>
  ),
});
const events = createRoute({
  getParentRoute: () => app,
  path: "/events",
  component: () => (
    <Only route={PAGES.events}>
      <EventsPage />
    </Only>
  ),
});
const trash = createRoute({
  getParentRoute: () => app,
  path: "/trash",
  component: () => (
    <Only route={PAGES.trash}>
      <TrashPage />
    </Only>
  ),
});
const settings = createRoute({
  getParentRoute: () => app,
  path: "/settings",
  component: () => (
    <Only route={PAGES.settings}>
      <SettingsPage />
    </Only>
  ),
});

export const router = createRouter({
  routeTree: root.addChildren([
    login,
    link,
    app.addChildren([index, runs, run, automations, profiles, profile, live, groups, group, events, trash, settings]),
  ]),
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

/** Signed out elsewhere (token revoked), or kept out (the licence ended): back to the sign-in page. */
export function handleSignedOut(error: unknown) {
  if (!(error instanceof ApiError)) return;
  const keptOut = error.code === "forbidden" && (error.details as { shutOut?: boolean } | undefined)?.shutOut === true;
  if (error.code !== "unauthorized" && !keptOut) return;
  if (keptOut) signInNotice = error.message;
  queryClient.setQueryData(keys.session, { signedIn: false });
  void router.navigate({ to: "/login" });
}
