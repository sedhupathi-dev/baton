# HTTP API

Everything baton does is a call to its HTTP API; the web UI and the CLI are clients of it. JSON in and out, under
`/api/…`. Every route is declared once with its input and output schemas in `packages/shared/src/api/routes.ts`.

## Connecting

| From | How | Auth |
|---|---|---|
| The baton machine (CLI, scripts, hooks) | The Unix socket `BATON_HOME/baton.sock` | None (full rights), or an optional `Authorization: Bearer` token whose scope applies |
| A browser on the LAN | The network port (default 4700) | A user's password → a cookie session (the web UI) |
| Another machine (scripts, a CLI) | The network port | A token, and only while the `remoteApi` setting is on |
| Outside the local network | A trusted proxy, over https ([remote-access.md](remote-access.md)) | As above; a token also needs `remoteApiFromInternet` |

`/api/mcp` is MCP for agents, not one of these routes: see [mcp.md](mcp.md#over-the-network-apimcp).

After too many wrong passwords, sign-in answers `429` (`too_many`) with `Retry-After`. A request body may be 16 KB
for signing in (and from anyone not signed in), 10 MB for starting a run (its `input`) and 1 MB otherwise; a bigger one
gets `413` (`too_large`).

```sh
curl --unix-socket ~/.baton/baton.sock http://baton/api/runs
```

Remote access, when you need it (it's off by default; ssh to the machine is usually simpler):

```sh
baton config set remoteApi=true                 # on the baton machine
baton token create my-script                    # full token (default), shown once
baton token create my-agent --agent             # limited agent token, shown once
curl -H "Authorization: Bearer bt_…" http://<host>:4700/api/runs
```

### Token scopes

A token also acts with no more than its user's role: see [users.md](users.md).

Tokens have a `scope` of `full` (default, and all pre-existing tokens) or `agent`. Tokens can also be created and
revoked in Settings in the web UI. A token's rights are enforced the same way whether it is sent as a bearer token
over the network, as the `baton_session` cookie (`__Host-baton_session` over https), or over the local socket. An unknown or revoked token always
returns `401`, including on the local socket (it never falls back to full rights).

An `agent` token is limited to:
- `health`, `status`, `session.get`, `automations.list`, `automations.get`, `profiles.list`, `runs.list`, `stats.automations`
- `runs.start` (without `hooks`, `noDefaultHooks` or `inputFrom`), `runs.manual` (no URL or `http(s)` only)
- `runs.get`, `runs.claim`, `runs.touch`, `runs.release`, `runs.resume`, `runs.keep`, `runs.park`, `runs.stop` — all run responses omit `input`, `state`, and saved `error` details (`null`, with `redacted: true`)
- `runs.page` — `snapshot`, `click`, `fill`, `fillSecret`, `select`, `press`, `goto` (`http(s)` only), `screenshot` ([secrets covered](secrets.md#pictures); its file, `agent-*.png`, only with the claim), `upload` (files resolved via `realpath` inside `agentUploadDir`), and `batch` of those (checked before the first command runs); the page tool also refuses to read or act on tabs whose URL is not `http(s)` or `about:blank`
- `runs.log` — a run's log, with stored secrets masked
- `runs.secrets` — names and allowed sites of secrets with non-empty `sites` for the run's profile (never values)

All other routes (settings, groups, profile details/changes, browsers, hooks, secrets, tokens, trash, events, disk,
automations changes, run patch, run files (except the agent's own pictures), live view, `eval`, `action`) return `403 forbidden`.

What an agent token can still read or reach, so keep secrets out of these:
- **Run logs, reasons, results and page command results** have stored secret values masked
  ([what's masked](secrets.md#whats-masked)) and filled password fields show `[secret]`, though a site can still
  display a value in a way Baton doesn't recognise (cut in pieces, or in a [picture](secrets.md#pictures)).
- **An automation's file name, steps and input fields.** The hooks written in its file are left out (`hooks: []`).
- **Files an automation uploads itself.** If an automation takes file paths in its input, the agent chooses those
  paths; `agentUploadDir` only limits the agent's own `upload` command. Check the paths in the automation.
- **Every site the baton machine can open**, also ones only reachable from there (`localhost`, the LAN),
  and the debugging port of baton's browsers, which lists the addresses and titles of their open tabs.

An agent running as the same user on the same machine can open the socket without a token or read `BATON_HOME`, so
an agent token is a real security boundary only for an agent on another machine or under another user account.

Don't expose the port to the internet. To reach baton from outside your network, see
[remote-access.md](remote-access.md).

From TypeScript, use the typed client: `localClient()` (the socket) or `createClient({ url, token })`, both from
`@thirailabs/baton`, then `client.call("runs.list", { query: { status: "queued" } })`; or `startRun` and
`waitForRun` ([running.md](running.md#from-a-script)).

## Routes

| Area | Routes |
|---|---|
| Server | `GET /api/health`, `GET /api/status`, `GET /api/disk` (bytes used per part of `BATON_HOME`, and free; measured at most once a minute) |
| Settings | `GET/PATCH /api/settings` |
| Groups | `GET/POST /api/groups`, `GET/PATCH/DELETE /api/groups/:name` |
| Profiles | `GET/POST /api/profiles`, `GET/PATCH/DELETE /api/profiles/:name` |
| Browsers | `POST/DELETE /api/profiles/:name/browser`, `GET /api/browsers` |
| Automations | `GET/POST /api/automations`, `GET/DELETE /api/automations/:name`, `POST …/:name/reload` |
| Runs | `POST/GET /api/runs` (`handoverAtEnd`: wait for a takeover after the last item; the list is one page `{ runs, next, total }`, filtered by `status`, `active`, `automation`, `profile`, `since`, and paged with `limit` and `before=<next>`), `GET/PATCH /api/runs/:id` (sensitive values of `input` read `[sensitive]`; `POST /api/runs` with `inputFrom: <run id>` instead of `input` starts the same automation with that run's input) (`stats` is null for older runs), `POST …/:id/stop`, `GET …/:id/log`, `GET …/:id/files/:name` |
| Statistics | `GET /api/stats/automations?days=&automation=` (1–90 days, default 30; excludes `manual` runs). `via` `web` counts as a person and `cli`/`remote` as an agent (even when a person uses the CLI). Median duration counts from first start to end (waiting included), whereas a run's `Total` is the sum of its spans (`running`, `waiting`, `controlled`, `resting`), so they differ if the run was parked or re-queued. `pageCommands` counts commands that worked (never failed commands or their text; in a batch only those `done`). |
| Manual runs | `POST /api/manual-runs { profile, url? }`: a tab in the profile's browser that waits for a takeover (baton's own `manual` automation); resuming it ends it |
| Takeover | `POST /api/runs/:id/claim`, `…/touch`, `…/release`, `…/resume`, `…/park`, `…/page`, `…/keep` (stay in control of a run whose `until` check passed), `GET /api/runs/:id/secrets` (fillable secret names and allowed sites for the run's profile; allowed for agent tokens) |
| Hooks | `GET/POST /api/hooks`, `DELETE /api/hooks/:id` |
| Channels | `GET/POST /api/channels`, `PATCH/DELETE /api/channels/:name`, `POST /api/channels/:name/test` (admins; addresses and passwords go in only, see [messages.md](messages.md)) |
| Secrets | `GET /api/secrets?group=&profile=` (own and inherited metadata, never values), `POST /api/secrets` (create/update value or sites; returns `warnings` for local `http://`), `DELETE /api/secrets/:name?group=&profile=` (all three refused for agent tokens) |
| Events | `GET /api/events?after=&limit=` |
| Takeover links | `POST /api/runs/:id/links`; `GET /api/links`, `DELETE /api/links/:id` (admins); `POST /api/link/open` and `/api/link/use` with the secret in the body, for the link's page. A link's session is a cookie that counts only with the header `x-baton-link: 1` (or `?link=1`), for its one run, see [links.md](links.md) |
| Audit log | `GET /api/audit` (filters and pages), `GET /api/audit/check`, `GET /api/audit/export?format=jsonl\|csv` (a file, not JSON): admins with a team licence, see [audit.md](audit.md) |
| Trash | `GET/DELETE /api/trash`, `POST /api/trash/:id/restore`, `DELETE /api/trash/:id` |
| Sign-in | `POST/GET/DELETE /api/session` (web), `GET/POST /api/tokens`, `DELETE /api/tokens/:id` |
| Live view | WebSocket `GET /api/live/:profile` |

Errors are `{ "error": "<code>", "message": "…" }` with a matching status: `invalid` 400, `unauthorized` 401,
`forbidden` 403, `not_found` 404, `conflict` and `over_limit` 409, `page_failed` 422, `internal` 500.
