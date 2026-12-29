# MCP server (`baton mcp` and `/api/mcp`)

`baton mcp` exposes Baton's loaded automations and takeover controls as tools over the Model Context Protocol
(stdio). Instead of driving a browser click by click, an agent starts an automation with one tool call, gets a
short result, and inspects the page only when something unexpected stops the run.

## Adding it to an agent program

Create an agent token first (`baton token create my-agent --agent`), then configure your MCP client to start
`baton mcp` with `BATON_TOKEN`:

```json
{
  "mcpServers": {
    "baton": {
      "command": "baton",
      "args": ["mcp"],
      "env": {
        "BATON_TOKEN": "bt_..."
      }
    }
  }
}
```

On the baton machine, `BATON_TOKEN` without `BATON_URL` is sent over the local Unix socket (so `remoteApi` can stay
off). From another machine, set both `BATON_URL` and `BATON_TOKEN` (with `remoteApi=true`), or launch `baton mcp`
over SSH.

### Connecting to Baton on another machine over SSH

If Baton runs on another host, launch `baton mcp` over SSH:

```json
{
  "mcpServers": {
    "baton": {
      "command": "ssh",
      "args": ["baton-host", "baton", "mcp"]
    }
  }
}
```

### Options

- `--only <a,b>`: expose only the named automations (comma-separated).
- `--no-takeover`: omit all `takeover_*` and `page_*` tools (the agent can start and inspect runs, but cannot take control of tabs).
- `--as <name>`: name shown as the controller while this agent holds a run (default: the client name from the MCP handshake).

## Over the network (`/api/mcp`)

The Baton server itself answers MCP's Streamable HTTP at `/api/mcp`, with the same tools, for clients on a machine
where `baton` isn't installed. It is **off** until an admin turns it on.

1. Turn it on, in Settings ("MCP over the network") or on the baton machine:
   `baton config set mcpOverNetwork=true`. From another machine `remoteApi` has to be on too.
2. Make an agent token: `baton token create my-agent --agent`. No other token is taken, and no cookie.
3. Give the client the address and the token as a header. Where it goes varies; a typical configuration:

```json
{
  "mcpServers": {
    "baton": {
      "url": "https://baton.example.com/api/mcp",
      "headers": { "Authorization": "Bearer bt_..." }
    }
  }
}
```

Use https whenever the token crosses a network you don't trust. The token only ever goes in the header: an address with
a token in it is refused, as addresses end up in logs. `baton status` says whether it's on.

`?only=a,b` and `?takeover=off` in the address do what `--only` and `--no-takeover` do; they can only take away, and
anything else in the address is refused. There is no `--as`: the controller is named after the user and the token
(`anna (my-agent)`), or the token alone.

**From outside the local network** it needs what [remote access](remote-access.md) needs: a trusted proxy, https for
`publicUrl`, and `remoteApi` and `remoteApiFromInternet`. Baton sends a keep-alive every 15 seconds while a tool waits,
so the proxy's usual time-outs are enough; it mustn't hold back a streamed answer (nginx: `proxy_buffering off` if it
ignores baton's `X-Accel-Buffering` header). A page in a browser may only call it from baton's own address.

**Sessions and limits**

- A client gets a session when it connects, which only its token can use. It ends when the client ends it, after 30
  minutes without a request, when the token is revoked or its user disabled, the moment the setting is turned off,
  and when the server stops. The runs it holds are then released.
- A lost connection stops a waiting tool but not the session. After a server restart the client starts a new session;
  runs it held come free when their claim runs out (`claimIdleMin`).
- At most 20 sessions a token and 200 in all. For a new one the session idle longest ends (of the same token first),
  but never one that holds a run; when there is none to end, the answer is `429`.
- At most 10 requests at once in a session, 30 for a token and 100 in all (more get `429`), and 1 MB a request, one
  message in each.
- There is no stream for messages from the server (`GET` answers `405`), and no sign-in with OAuth: a client has to be
  able to send a header.

## Tools

### One tool per loaded automation

Every loaded automation appears as `run_<name>` (dashes kept; names over 64 characters are truncated with a short
hash). The list is refreshed on every `tools/list`, so newly added automations appear without restarting the MCP
server.

Input: `{ profile, input, requestKey? }`, where `input` matches the automation's own input schema. Passing a
`requestKey` makes retries safe: repeating the same key with the same automation, profile, and input returns the
existing run (remembered as long as the run exists in Baton); reusing the key with different parameters returns a
conflict error.

### Fixed tools

| Tool | Does |
|---|---|
| `runs_list` | List runs (unfinished by default, at most 20) |
| `runs_show` | Show one run's status, step, reason, URL, and result (with an agent token, `input`, `state`, and saved `error` details are omitted) |
| `runs_wait` | Wait up to 50 s for a run to finish or stop for takeover (call again to keep waiting) |
| `profiles_list` | List profiles: what each is for (`about`), whether it's busy, and whether the agent may only fix its waiting runs ([settings](settings.md#which-profiles-agents-may-use)) |
| `takeover_claim` | Take control of a run (waits up to 50 s if still running, or is refused then where agents may only fix waiting runs; lists fillable secret names if any exist) |
| `takeover_start` | Open a tab in a profile's browser as a manual run you control |
| `takeover_resume` | Hand a held or parked run back to its script (or end a manual run) |
| `takeover_release` | Release control without resuming so someone else can take it |
| `takeover_park` | Give up a waiting run for now (closes its tab, frees the browser) |
| `page_snapshot` | Page as text (`view`: `"usable"` by default or `"full"`, `changes`: only what changed since last snapshot, `within`: scope to one ref) |
| `page_act` | Run 1 to 20 page commands (`click`, `fill`, `fillSecret`, `select`, `press`, `goto`, `upload`, `snapshot` with `view`/`changes`/`within`, also `"usable"` by default) in order |
| `page_screenshot` | Capture a PNG screenshot of the held run's tab with [secrets covered](secrets.md#pictures), at most 1 MB |

No MCP tool runs arbitrary code (`eval` is not exposed). Claim IDs stay inside the `baton mcp` process; if the
client disconnects or the process is stopped, any held runs are automatically released.

## Permissions and safety

Give `baton mcp` an agent token (`baton token create <name> --agent`, passed in `BATON_TOKEN`) so the server
enforces limited rights: the agent can run automations, list profiles and runs, list fillable secret names for a
run, read a run's log (with secrets masked), and take over runs using safe page commands (`snapshot`, `click`, `fill`, `fillSecret`, `select`, `press`,
`goto` to `http(s)`, `upload` from `agentUploadDir`, and `screenshot` with [secrets covered](secrets.md#pictures)), while admin routes, secrets management, hooks,
other files, `eval`, `action`, and non-`http(s)` tabs are refused with 403.

Be aware of two current limits:
- Page results mask stored secret values and filled password fields show `[secret]`, but a site can still show a
  value in a way Baton doesn't recognise (cut in pieces, or in a [picture](secrets.md#pictures)). Run logs, reasons
  and results are [masked](secrets.md#whats-masked) too.
- An agent running as the same OS user on the same machine can still open `BATON_HOME/baton.sock` without a token
  or read `BATON_HOME` directly, so there an agent token only prevents accidents. It is a real security boundary
  only for an agent on another machine or under a separate user account.

Page snapshots, action outputs, and screenshots come from untrusted web pages and are marked as untrusted data.
Follow the takeover rules in [agents.md](agents.md): never type passwords directly (use `fillSecret` by name for
stored site passwords, or park the run), never enter one-time codes or payment details, never solve CAPTCHAs,
never repeat a `once` step without checking first, and park runs when unsure.
