import type { PolicyRouteName } from "../http/policy.ts";
import { TEST_PASSWORD } from "./api-harness.ts";

/** Minimal valid HTTP request for each route so validation passes and the policy/auth layer decides. */
export function requestFor(route: PolicyRouteName): { method: string; path: string; body?: unknown } {
  switch (route) {
    case "health":
      return { method: "GET", path: "/api/health" };
    case "status":
      return { method: "GET", path: "/api/status" };
    case "disk":
      return { method: "GET", path: "/api/disk" };
    case "session.create":
      return { method: "POST", path: "/api/session", body: { password: TEST_PASSWORD } };
    case "session.get":
      return { method: "GET", path: "/api/session" };
    case "session.delete":
      return { method: "DELETE", path: "/api/session" };
    case "tokens.create":
      return { method: "POST", path: "/api/tokens", body: { name: "extra", password: TEST_PASSWORD } };
    case "tokens.list":
      return { method: "GET", path: "/api/tokens" };
    case "tokens.revoke":
      return { method: "DELETE", path: "/api/tokens/nonexistent" };
    case "settings.get":
      return { method: "GET", path: "/api/settings" };
    case "settings.patch":
      return { method: "PATCH", path: "/api/settings", body: { set: {} } };
    case "groups.list":
      return { method: "GET", path: "/api/groups" };
    case "groups.create":
      return { method: "POST", path: "/api/groups", body: { name: "g-new" } };
    case "groups.get":
      return { method: "GET", path: "/api/groups/team" };
    case "groups.patch":
      return { method: "PATCH", path: "/api/groups/team", body: { set: {} } };
    case "groups.delete":
      return { method: "DELETE", path: "/api/groups/nonexistent" };
    case "profiles.list":
      return { method: "GET", path: "/api/profiles" };
    case "profiles.create":
      return { method: "POST", path: "/api/profiles", body: { name: "p-new", group: "team" } };
    case "profiles.get":
      return { method: "GET", path: "/api/profiles/acct-a" };
    case "profiles.patch":
      return { method: "PATCH", path: "/api/profiles/acct-a", body: { set: {} } };
    case "profiles.delete":
      return { method: "DELETE", path: "/api/profiles/nonexistent" };
    case "browser.open":
      return { method: "POST", path: "/api/profiles/nonexistent/browser", body: {} };
    case "browser.touch":
      return { method: "POST", path: "/api/profiles/nonexistent/browser/touch", body: { holderId: "h1" } };
    case "browser.close":
      return { method: "DELETE", path: "/api/profiles/nonexistent/browser" };
    case "browsers.list":
      return { method: "GET", path: "/api/browsers" };
    case "events.list":
      return { method: "GET", path: "/api/events" };
    case "automations.list":
      return { method: "GET", path: "/api/automations" };
    case "automations.add":
      return { method: "POST", path: "/api/automations", body: { path: "/nonexistent/auto.ts" } };
    case "automations.get":
      return { method: "GET", path: "/api/automations/nonexistent" };
    case "automations.reload":
      return { method: "POST", path: "/api/automations/nonexistent/reload" };
    case "automations.delete":
      return { method: "DELETE", path: "/api/automations/nonexistent" };
    case "runs.start":
      return { method: "POST", path: "/api/runs", body: { automation: "nonexistent", profile: "acct-a", input: {} } };
    case "runs.manual":
      return { method: "POST", path: "/api/manual-runs", body: { profile: "nonexistent", url: "https://app.example.com" } };
    case "runs.list":
      return { method: "GET", path: "/api/runs" };
    case "runs.get":
      return { method: "GET", path: "/api/runs/nonexistent" };
    case "runs.patch":
      return { method: "PATCH", path: "/api/runs/nonexistent", body: { priority: 1 } };
    case "runs.stop":
      return { method: "POST", path: "/api/runs/nonexistent/stop" };
    case "runs.claim":
      return { method: "POST", path: "/api/runs/nonexistent/claim", body: { as: "bot" } };
    case "runs.touch":
      return { method: "POST", path: "/api/runs/nonexistent/touch", body: { claim: "cl_1" } };
    case "runs.release":
      return { method: "POST", path: "/api/runs/nonexistent/release", body: { claim: "cl_1" } };
    case "runs.resume":
      return { method: "POST", path: "/api/runs/nonexistent/resume", body: {} };
    case "runs.keep":
      return { method: "POST", path: "/api/runs/nonexistent/keep", body: { claim: "cl_1" } };
    case "runs.park":
      return { method: "POST", path: "/api/runs/nonexistent/park", body: {} };
    case "runs.page":
      return { method: "POST", path: "/api/runs/nonexistent/page", body: { claim: "cl_1", command: { kind: "snapshot" } } };
    case "runs.secrets":
      return { method: "GET", path: "/api/runs/nonexistent/secrets" };
    case "runs.log":
      return { method: "GET", path: "/api/runs/nonexistent/log" };
    case "runs.link":
      return { method: "POST", path: "/api/runs/nonexistent/links" };
    case "links.list":
      return { method: "GET", path: "/api/links" };
    case "links.revoke":
      return { method: "DELETE", path: "/api/links/nonexistent" };
    case "link.open":
      return { method: "POST", path: "/api/link/open", body: { secret: "nonexistent" } };
    case "link.use":
      return { method: "POST", path: "/api/link/use", body: { secret: "nonexistent" } };
    case "stats.automations":
      return { method: "GET", path: "/api/stats/automations" };
    case "hooks.list":
      return { method: "GET", path: "/api/hooks" };
    case "hooks.add":
      return { method: "POST", path: "/api/hooks", body: { on: ["run.done"], command: "true" } };
    case "hooks.delete":
      return { method: "DELETE", path: "/api/hooks/nonexistent" };
    case "channels.list":
      return { method: "GET", path: "/api/channels" };
    case "channels.add":
      return {
        method: "POST",
        path: "/api/channels",
        body: { name: "alerts", kind: "slack", webhook: "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx" },
      };
    case "channels.change":
      return { method: "PATCH", path: "/api/channels/nonexistent", body: { paused: true } };
    case "channels.remove":
      return { method: "DELETE", path: "/api/channels/nonexistent" };
    case "channels.test":
      return { method: "POST", path: "/api/channels/nonexistent/test" };
    case "trash.list":
      return { method: "GET", path: "/api/trash" };
    case "trash.restore":
      return { method: "POST", path: "/api/trash/nonexistent/restore" };
    case "trash.delete":
      return { method: "DELETE", path: "/api/trash/nonexistent" };
    case "trash.empty":
      return { method: "DELETE", path: "/api/trash" };
    case "secrets.list":
      return { method: "GET", path: "/api/secrets" };
    case "secrets.set":
      return { method: "POST", path: "/api/secrets", body: { name: "pw", value: "v1", sites: ["https://app.example.com"] } };
    case "secrets.delete":
      return { method: "DELETE", path: "/api/secrets/nonexistent" };
    case "users.list":
      return { method: "GET", path: "/api/users" };
    case "users.create":
      return { method: "POST", path: "/api/users", body: { name: "lee", role: "operator", password: TEST_PASSWORD } };
    case "users.update":
      return { method: "PATCH", path: "/api/users/nonexistent", body: { disabled: true } };
    case "users.delete":
      return { method: "DELETE", path: "/api/users/nonexistent" };
    case "me.get":
      return { method: "GET", path: "/api/me" };
    case "me.password":
      return { method: "POST", path: "/api/me/password", body: { old: TEST_PASSWORD, password: "another long one" } };
    case "licence.get":
      return { method: "GET", path: "/api/licence" };
    case "licence.set":
      return { method: "POST", path: "/api/licence", body: { key: "BATON1.a.b" } };
    case "audit.list":
      return { method: "GET", path: "/api/audit" };
    case "audit.check":
      return { method: "GET", path: "/api/audit/check" };
    case "audit.export":
      return { method: "GET", path: "/api/audit/export" };
    case "licence.delete":
      return { method: "DELETE", path: "/api/licence" };
    case "runs.file":
      return { method: "GET", path: "/api/runs/nonexistent/files/shot.png" };
    case "live.connect":
      return { method: "GET", path: "/api/live/acct-a" };
    case "live.download":
      return { method: "GET", path: "/api/live/acct-a/downloads/dl1" };
  }
}
