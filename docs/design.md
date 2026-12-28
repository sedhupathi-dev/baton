# Baton design

## What baton is

A self-hosted server for Playwright automations that can be **handed over** mid-run. Scripts do the routine work.
When something unexpected happens, the run stops on that screen and control passes to a human (live in the web UI)
or an AI agent (through an API/CLI). Whoever holds it fixes the screen and hands control back, telling the run which
step to continue from.

Baton has **no built-in AI**. It raises events. What reacts to them (a webhook, a shell command that starts whatever
agent tool you use, a person) is up to you.

The name is the metaphor: the server owns every browser and passes it, like a baton, between the script, an agent
and a human.

## Concepts

| Term | Meaning |
|---|---|
| **Profile** | A persistent browser identity (a Chromium user-data dir: cookies, logins). Created and logged into from the web UI. |
| **Group** | A named set of profiles that share settings (concurrency, display mode, timeouts, hooks, retention). A profile is in exactly one group. |
| **Automation** | Code that you write and register: an input schema, steps, optional actions. |
| **Run** | One execution of an automation on one profile with one input. It has a status, saved state, logs and artifacts. |
| **Step** | A named unit of an automation. Steps are the points where a run can be resumed, rested or handed over. |
| **Slot** | A running browser. Baton enforces one global limit: `maxBrowsers`. |
| **Holder** | Who controls a run right now: `script`, `agent` or `human`. |

## Decisions

- Node.js + Playwright, TypeScript.
- One global limit: the number of browsers open at the same time.
- Queue order: higher priority first. At equal priority, a run that already started (resting) goes before one that
  hasn't. **Never stop a run midway** (except a manual stop). A run gives up its browser only when its script says so
  (`rest`) or when it ends.
- Profiles are grouped by name, and settings are configured per group. Whether a profile can run two automations at
  the same time is a group setting, because sometimes it must (different sites).
- Takeover timeout configurable in the web UI, including "never".
- Anything unexpected → always screenshot (plus page snapshot), kept for debugging. Script logs are stored and
  cleaned up after a configurable retention period.
- Events go to webhooks and/or shell commands. Agent support = a command hook (e.g. starting your agent tool). Nothing
  agent-specific is built in.
- Status can also be polled through the API, or seen in the web UI.
- Humans interact with the browser live in the web UI. Agents get an API during takeover: screenshot, page snapshot,
  run Playwright code against the page, run steps or actions, resume.
- CLI first, and the CLI is a thin wrapper over the HTTP API with no logic in it, and MCP uses the
  same API (`baton mcp` and `/api/mcp`, see [mcp.md](mcp.md)).
- The web UI is reached from the internet only through a proxy with TLS ([remote-access.md](remote-access.md)).

## Architecture

```
            ┌──────────────────────────── baton server (one long-running process) ─────────────────────────────┐
 external   │  HTTP API + WebSocket ── web UI (profiles, runs, live view, logs, settings, takeover)              │
 script ───►│  Scheduler (queue, priority, maxBrowsers, locks)                                                   │
 / cron     │  Browser manager (launch/close Chromium per profile, CDP, screencast, input)                       │
            │  Store (SQLite: profiles, groups, runs, step state, events, settings) + artifacts on disk          │
            │  Hooks (webhooks, commands)                                                                        │
            └──────┬──────────────────────────────┬───────────────────────────────────────────────────────────────┘
                   │ fork + IPC                   │ CDP (connectOverCDP, 127.0.0.1)
            ┌──────▼──────┐               ┌───────▼─────────────┐
            │ run process │──── CDP ─────►│ Chrome (one per     │◄── screencast/input ── web UI
            │ (your steps)│               │ profile, on Xvfb)   │◄── agent API (screenshot/eval)
            └─────────────┘               └─────────────────────┘
```

- **The server owns the browsers.** Scripts never launch one. Takeover, live view, the slot limit and cleanup all
  live in one place, and the browser stays open on the failing screen while a takeover waits.
- **One child process per run** (`child_process.fork`: a new Node process with a message channel to the server, not
  a copy of the server). The server stays the supervisor: it starts the process, receives its messages (log lines,
  step finished + state, rest, failure), is the only writer to the database, and acts when the process exits. Why
  a process: a crash, hang or leak in a script can't affect the server or other runs; Stop can kill it outright;
  each run loads the automation's current code, so an edited automation is picked up by the next run without
  restarting the server. Cost: about 40–60 MB per run process, small next to Chrome. If the server stops, its run
  processes stop too (browsers stay); at start it re-queues those runs from their last finished step.
  See "Runs" below.
- **Two runs on one profile share its browser** (Chromium allows one process per user-data dir). Each run gets its
  own tab(s). The browser counts once against `maxBrowsers`, and closes when no run or viewer holds it.
- **Durable; power cuts are expected.** The machine can lose power at any moment and boots baton again
  on its own. See "Power cuts and restarts".

## Writing an automation

```ts
import { defineAutomation, seconds } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "upload-listing",
  describe: "Create listings on the dashboard, one per item",
  sites: ["app.example.com"],
  input: z.object({ site: z.url(), listings: z.array(z.object({ title: z.string(), price: z.number() })) }),
  state: z.object({ created: z.array(z.string()).default([]) }),
  items: (input) => input.listings, // the steps run once per item, from `start`
  start: "open",
  steps: {
    open: async ({ page, input, handover }) => {
      await page.goto(new URL("/listings/new", input.site).href);
      if (page.url().endsWith("/login")) return handover("Signed out: sign in, then resume at open");
      return "details";
    },
    details: {
      describe: "Fill the form",
      restartOn: /form loaded broken/, // this error starts the item over (restartLimit, default 1)
      run: async ({ page, item }) => { /* … */ return "submit"; },
    },
    submit: {
      // Never run twice for one item. Cut off inside it? Baton asks `outcome` first: a step to go on with,
      // or null to run it again. `once: true` (no outcome) stops for a takeover instead.
      once: { outcome: async ({ page, item }) => ((await isListed(page, item)) ? "done" : null) },
      run: async ({ page, state, wait }) => { /* … */ await wait(seconds(2)); return "done"; },
    },
  },
  result: (state) => ({ created: state.created }),
});
```

- A step returns the **next step's name** or `"done"` (the item, or the run, is finished). Step names, input,
  state, item and result are all typed from the definition; returning a step that doesn't exist doesn't compile.
- `state` is saved after every step and checked against its schema; a restart continues from it.
- Inside a step: `page`, `context` (the run's own tab), `input`, `state`, `item`, `log.info/warn/error`,
  `screenshot(name)`, `wait(duration)`, `handover(reason, { until })`, `restartItem(reason)`, `type`, `pause`,
  `pace`, and `signal` (aborted on Stop).
- Durations are typed values (`ms`, `seconds`, `minutes`, `hours`), never parsed strings.
- An uncaught error in a step stops the run for a takeover, with the failure captured (below).
- `describe` texts are what people and agents read to understand the automation.
- Scripts start runs with `startRun(client, automation, profile, input)`: the input is typed by the automation's
  schema and `finished()` returns the typed result.
- Also: `rest` (below), `actions` for takeovers, and the helpers (below).

### Runs

- **Registration:** `baton automation add <file>` stores the file's absolute path. Baton reads the file in a
  short-lived separate process (name, steps, input as JSON Schema); the server never loads automation code. Each
  run loads the current file.
- **A run:** queued → running → done, or needs takeover, failed, stopped. One run per profile at a time; a run takes
  a new browser only below `maxBrowsers` (an idle browser nobody holds is closed to make room); oldest first.
- **Its process** connects to the profile's browser over CDP and opens its own tab; done or stopped closes that
  tab, a takeover keeps it. It reports steps, checkpoints, log lines, console errors and files over typed IPC;
  the server writes everything (database, `runs/<id>/`).
- **Failure capture:** `failed-<step>.png`, `failed-<step>.aria.txt` (the page as an accessibility tree),
  `failure.json`, plus `console.jsonl` and `log.jsonl` for the whole run.
- **After a restart** a run that was running goes back in the queue and continues from its last finished step, in
  a new tab; the step that was cut off is repeated, or asked about (`once`). Steps that need a certain page check
  where they are (the example's `details` goes back to `open`).

### `rest`

`return rest(duration, next)` from a step is a break. The run becomes `resting`: its process ends, its tab
closes and its browser closes too unless another run or a viewer is using it, so the slot is free for other
profiles. At the wake time it's queued again (as a run that already started) and goes on at `next` in a fresh tab
(and browser). `next` uses a step's words: a step name continues this item there, `"done"` goes on with the next
item. A short pause that keeps the browser is `wait(duration)` instead; the run stays `running`.
Randomness is separate: `between(minutes(10), minutes(25))` picks one duration, `randomInt(8, 12)` one count.

## Scheduling

- **Order:** priority (whole numbers, default the profile's `defaultPriority`, higher first, negatives for "after
  normal work") → runs that already started (woke from a rest, re-queued after a restart, resumed from parked) →
  oldest. Running runs are never stopped to make room. `notBefore` (`baton run --at 09:30`) holds a run back
  until then. Queued and resting runs can be changed: `baton runs priority <run> <n>`, `runs.patch`.
- **A run starts** when its time has come, its profile's rule allows it next to the runs holding that profile
  (running, resting, waiting for a takeover), and a browser is free: its profile's is open, fewer than
  `maxBrowsers` are open, or an idle one (nobody holds it, and no due run wants it) is closed to make room.
- **Runs per profile** (group setting): `one-at-a-time`; `one-per-site` (default): two runs on a profile wait
  for each other when their automations' `sites` share a domain (no `sites`: the automation is its own site);
  `unrestricted`. Each run has its own tab and its own controller, so sharing a browser needs nothing else.
- The decision is one pure function (`runs/scheduler.ts`): queued and holding runs, open browsers, settings in;
  runs to start (and idle browsers to close first) and why the others wait out. Why a run waits shows on
  `runs.list`/`runs.get` (`waitingFor`) and in the web UI.
- **Manual browser sessions** count as browsers too. When the limit is already reached, baton **asks** first and
  shows the machine's CPU, memory and load (from `/proc`). Opening anyway goes over the limit: with a limit of 2
  it becomes 3 of 2, and no run starts until fewer than 2 are open. The CLI does the same with `--over-limit`.

## Takeover

One rule: **one controller per run.** The script, one person or one agent controls a run's tab at any moment;
everyone else watches. Control passes only by explicit steps.

1. A step throws, calls `handover(reason)`, or someone takes control from the running script (now, after this
   step, after this item, or at the end). The run → `needs takeover`, its tab kept on that screen, the failure
   captured (screenshot, page as text, failure.json). At the last boundary, "after this step" and "after this
   item" mean the end, so a claim is never dropped.
2. Someone claims it: `baton takeover claim <run> --as <name>` (or "Take control" in the web UI). The claim id
   goes with every later command; others get "controlled by …". An agent's claim ends after `claimIdleMin` (30)
   without a command; a person's while their page stops pinging. The run then waits again and the
   needs-takeover hook fires again.
3. Tools for whoever holds it (API, CLI): `page snapshot|screenshot|click|fill|select|press|goto|upload|eval`, the
   automation's `actions`. Each runs in a short-lived process attached to the run's tab. People use the live
   view, which only passes input from whoever controls the tab shown.
4. Hand back: `resume` (at the unfinished step, a `once` step's `outcome` asked first), `resume --from <step>
   [--item n]` (exactly there), `release` (back to waiting), `park`, or `stop`. Resume goes on **in the same tab**.
5. **`parked`**: given up for now. Tab closed, browser let go, screenshot kept; resuming queues it again and it
   continues in a new tab at the chosen step. A waiting run nobody holds for `takeoverTimeoutMin` (group or
   global, or never) is parked; so is one whose browser closes.
6. Agents get `docs/agents.md`, written for them. `examples/hooks/takeover-agent.sh` starts one from a hook.
7. **Held at the end:** a run started with `handoverAtEnd`, or claimed `--when end`, waits after its last
   item instead of finishing: `needs takeover` with `atEnd` (nothing failed: an `end.png`, no failure capture;
   hooks see `atEnd: true`). The run process holds only if it ran a step, so `resume` starts a process at the
   position past the last item, which runs nothing and finishes `done` with the result; `--item n` runs an item
   again (and holds again); `--from` alone is refused. The takeover timeout finishes it instead of parking it.
8. **Manual runs:** `baton takeover start <profile> [--url]` (`POST /api/manual-runs`) queues a run of
   baton's own `manual` automation (built into the runner, path `baton:manual`, name reserved): one step opens the
   URL, then it holds at the end. So the page commands work on a profile without an automation, through the same
   claim, live view and scheduler as any run. Only the run's own hooks fire (none by default).

## Events and hooks

Events: `run.queued`, `run.started`, `run.step`, `run.needs_takeover`, `run.control_requested`, `run.claimed`,
`run.released`, `run.resumed`, `run.parked`, `run.done`, `run.failed`, `run.stopped`, and `browser.*`.

Hooks come from three places, and all of them run: the automation's file (`hooks: [{ on, command }]`), global
settings (web UI or `baton hook add`), and the run itself (`baton run … --hook-cmd/--hook-url [--hook-on …]`;
`--no-default-hooks` skips the other two).

```ts
{ on: ["run.needs_takeover"], command: "/home/me/bin/takeover-agent" }   // event JSON on stdin; BATON_* env
{ on: ["run.done", "run.failed"], webhook: "http://192.168.0.5:8080/baton" } // POST, retried 3 times
```

Commands run on the baton machine with `BATON_HOME`, `BATON_EVENT` and `BATON_RUN_ID`, so `baton …` inside them
reaches the server through the socket. Output goes to the run's `hooks.log`. A command may run up to 2 h and
outlives a server restart.

## Triggering runs

```sh
baton run upload-listing --profile acct-a --input @items.json --priority 5 --hook-cmd ./notify.sh
```

which is `POST /api/runs { automation, profile, input, priority, hooks }`, returning `{ id }`. Then poll
`GET /api/runs/:id`, or wait for hooks.

## Web UI

React + TanStack Router/Query on the shared typed client; plain CSS with light and dark themes. The server serves
the built UI (`packages/web/dist`) next to `/api`; in development Vite serves it and forwards `/api`.

- **Pages:** sign-in; profiles by group (open, view, close; the browser limit at the top); profile and group pages
  (each setting with where its value comes from, edit and reset; move, delete); live view; events; trash; settings
  (global settings, signed-in devices and tokens, sign out). Runs and automations pages, and takeover.
- **Run page:** a problem layout (needs takeover, failed, parked: the screen, what's wrong, the actions, the latest
  log) or a progress layout (steps, log, screenshots); a run held at the end gets a calm "all done" box with
  Finish. The header has a back arrow (history back inside baton, else the runs list) and one time that fits the
  status ("ended 2h ago"), with the exact queued, started and ended times in a tooltip whose text can be selected
  (`components/Tooltip.tsx`, `When.tsx`).
- **Who is let in:** this machine and private LAN addresses (127/8, 10/8, 172.16/12, 192.168/16, ::1); anyone else
  only through a trusted proxy over https for `publicUrl`; `Host` must be a known name. Decided in one place
  (`http/request-source.ts`); see [remote-access.md](remote-access.md). Listening on `0.0.0.0` is IPv4 only.
- **Sign-in:** the admin password gets a token (named after the device) kept in an `HttpOnly`, `SameSite=Strict`
  cookie (`__Host-` and `Secure` over https). Sessions end when unused or too old (`auth/sessions.ts`); wrong
  passwords are limited (`auth/limits.ts`). Cookie-signed changes need the `x-baton-request` header (other sites can't send it);
  the live view's WebSocket accepts only baton's own origin.
- **Live view:** `GET /api/live/:profile?hold=` upgrades to a WebSocket (messages in `shared/live.ts`). One live
  session per watched browser, shared by its viewers, over its own typed CDP connection (not Playwright):
  - the active tab's screencast (JPEG frames, only while someone watches; each frame acknowledged only after every
    viewer got it, so a slow link gets fewer frames rather than a queue); frames, not video, because a still page
    costs nothing, text stays sharp, and no encoder runs on the server;
  - trusted mouse, wheel and keyboard input; paste as typed text; baton's own tab strip and address bar; tabs the
    page (or a script) opens come to the front;
  - alert/confirm/prompt/"leave this page?" shown and answered through CDP; the file picker intercepted while
    someone watches (files go to `BATON_HOME/uploads/` and are handed to the page); a focused native `<select>`
    listed beside the view and chosen with trusted key presses;
  - input sent while the session attaches is replayed; a viewer's connection keeps its hold alive.
  - browser downloads are listed only for the current live session; completed files are streamed through
    `GET /api/live/:profile/downloads/:id` as safe attachments and can be saved by viewers in control;
  - Copying out of the page is private to the viewer in control, capped, never stored or logged, and is available
    via the live-view toolbar and `Ctrl/Cmd+C`; a shortened-selection notice follows automatic and manual copies,
    and password fields, closed shadow roots, and cross-origin frames give no text.

## Connections

- **Same machine:** the CLI, hook commands and `baton mcp` talk to the server through a Unix socket,
  `BATON_HOME/baton.sock`, owner-only inside an owner-only folder. No login, no token: the file's permissions are
  the check. Over ssh it's the same (`ssh host baton …`). The requests use HTTP's format inside the socket, so the
  typed client and streaming work unchanged.
- **Web UI:** the TCP port, admin password → cookie session.
- **Another machine:** a URL and a token (`baton login --url …`, or `BATON_URL` + `BATON_TOKEN`), answered only while
  the global `remoteApi` setting is on (off by default). For hosting beyond the LAN, put it behind a TLS proxy.
- The CLI picks: `BATON_URL` if set, else the local socket if this machine runs a server, else a saved `baton login`,
  else an error saying how to connect. Auth sits only at
  the way in; the commands themselves never check who called.

## Configuration

Every setting after install can be changed from **both the web UI and the CLI** (`baton config get|set`,
`baton group set …`); both call the same API. Settings live in the database, not in files. Only what's needed to
start the server comes from flags/env (`BATON_HOME`, listen address and port); the admin password is set on first
start (`baton init`, which also sets the listen address, default `127.0.0.1`) and can be changed later.

## Browsers

Chromium-based only. Target: a server with no desktop and no monitor (Ubuntu Server, NixOS).
A real headed Chrome on a virtual display, so pages behave as they do for a person: no user-agent override, and a steady,
polite pace. Getting around bot detection is not a goal. A profile or group can use a proxy.

- **Launch:** baton spawns Chrome itself, detached, with `--user-data-dir=<profile>`,
  `--remote-debugging-port=<free port>` on 127.0.0.1, and no `--enable-automation`. The database records it (one
  `browsers` row: pid, port, display, holders, lease) before and after the launch. Anyone who needs the browser
  attaches with `connectOverCDP`: the run's process, the server (live view, screenshots, agent `eval`). Browsers
  outlive the server; at start it checks each row against `/proc` and reattaches.
- **Closing** asks Chrome to quit through its debugging protocol (`Browser.close`), so it saves cookies and
  logins; signals to its process group are the fallback. Signalling the group straight away loses cookies (the
  helper that writes them can die first).
- **Browser executable is configured** (`browser.executable`), default Google Chrome stable. Baton never depends on
  `npx playwright install` (those builds don't run on NixOS, and real Chrome is what we want anyway).
- **Display: Xvfb by default.** Headed Chrome on a virtual display that baton starts itself; works on
  Ubuntu, NixOS and Linux desktops (Wayland variables are removed from Chrome's environment so it uses the Xvfb
  display). Linux only. Sign-ins and watching happen in the live view, so no desktop window is needed. The display
  is set up in one function (Chrome flags + env), so it also offers `window` and `headless` modes.
- No user-agent override, no fixed emulated viewport, no page-world init scripts. Fonts of a normal desktop on the
  host (Noto incl. Indic and emoji).
- Driver: `playwright-core`.
- Checked: browsers stacked on one Xvfb display keep painting (17–27 frames/s each).
- Xvfb is started with `-displayfd`: it picks a free display itself, so two starters can't collide.
- Chrome rewrites its own command line (`/proc/<pid>/cmdline`) as one space-separated string; flags are read from
  either form.

- **Holders and idle close:** a browser stays open while something holds it (a manual session, a run).
  A manual hold ends after `manualIdleMin` without use (the live view touches it while someone watches); a
  browser nobody holds closes after the group's `idleCloseMin`.
- **No browser runs forever:** a sweep every 30 s closes dead browsers (process gone), hung ones (3 missed
  pings), and marked Chromes with no record (a launch the server never finished recording). A detached
  **watchdog** (one per `BATON_HOME`) closes browsers whose lease the server stopped renewing for
  `orphanCloseMin` (default 10), so a server that never comes back can't leave them running. Each close is an
  event with its reason. Only Chromes under this `BATON_HOME`'s profiles folder are ever touched.

## Helpers

Part of the automation definition and the step context, not separate imports: one way per thing.

- **Screens** (`screens: { name: { find, close | handover, until? } }`): installed with `page.addLocatorHandler`
  on the run's tab whenever its process starts. `close` clicks the named control (or presses Escape) and logs it,
  with a picture the first 3 times per screen and run; still there after 5 s → a takeover. `handover` stops the
  step at once: the handler rejects a promise the step machine races with the step (as a stop does), then holds
  the action that ran into it forever, so nothing is clicked under the screen. Disarmed once the steps end.
- **Resume when solved** (`until` on a handover or a screen): the run process sends its takeover `end` and stays,
  checking `until(page)` every 2 s while the server says to (`watch` messages: on while nobody holds the run or a
  person does in the web UI, off while an agent does or the person chose Keep control). On `solved` the server
  resumes the run at the unfinished step in the same tab (by "baton"), after a 5 s grace when a person holds it
  (`runs.keep` cancels). Resume, park and stop end the process. Not restored after a server restart (the `until`
  of a step is a closure only that process has).
- **Network drops** (`network`, per step `network: false`): in the step machine. A connection error (Chrome's
  `net::ERR_…` connection codes, or a Playwright timeout while the connection check fails) waits `retryAfter[i]`,
  then for the connection (HEAD to the sites, the `check` URL or the page's origin; below 500 = up) up to
  `offlineUpTo`, then runs the step again; a `once` step asks its outcome first. The run stays `running`, with
  its `waitingFor` from the process. The decision and the waits are injected, so it's unit-tested without a
  browser.
- **Pace** (`pace` on the automation, `--pace` per run, stored with the run): `ctx.type` (key by key with gaps,
  long text filled at once) and `ctx.pause` draw from the pace's ranges. Explicit `wait` and `rest` are never
  scaled.
- **Navigation log**: each main-frame navigation of the run's tab is a log line (`page → host/path`).

## Storage

- `BATON_HOME` (default `~/.baton`, owner-only): `baton.db` (SQLite), `server.json` (listen address, trusted proxies), `profiles/<id>/`,
  `trash/<id>/` (deleted profiles until purged), `runs/<id>/` (log.jsonl, console.jsonl, screenshots, aria snapshots, failure.json),
  `downloads/<profile id>/` (the browser's downloads, emptied when it opens).
- Downloads: Chrome has one download folder per browser, and every CDP connection that sets it (each run and page
  command, through Playwright) hands it back to Chrome's default when it disconnects, if it set it last. So all of
  them name the profile's folder, and the server keeps a connection of its own to each browser that sets the folder
  again after a run connects and after a run or page command ends (`browser/downloads.ts`).
- Database: Node's built-in SQLite through Kysely (fully typed). `store/tables.ts` is the one description of the
  schema: Kysely's types come from it and a test checks the migrated database against it. JSON columns are parsed
  with zod at the repository edge.
- Upgrades: before migrating an existing database the server stops the watchdog (which never migrates) and makes a
  checked copy beside it (`store/backup.ts`); pending migrations run in one transaction, one process at a time (`store/upgrade-lock.ts`). Going back: server-setup.md.
- Retention: a daily cleanup of run folders and logs older than N days (setting). Runs that ended in failure can be
  kept longer.

## Tech

TypeScript (strict, ESM, erasable syntax only, so Node runs `.ts` directly), Node ≥ 24, pnpm workspace:

| Package | Job | May import |
|---|---|---|
| `packages/shared` | zod schemas, API contract, shared types | nothing from baton |
| `packages/sdk` | what automations import (`defineAutomation`, helpers) | shared |
| `packages/server` | scheduler, store, browser manager, runner, hooks, HTTP | shared, sdk, mcp |
| `packages/cli` | the `baton` command: an HTTP API client | shared, mcp (never server) |
| `packages/mcp` | the MCP server: an HTTP API client | shared (never server) |
| `packages/web` | React + Vite web UI | shared (never server) |
| `packages/baton` | `@thirailabs/baton` (the `baton` command and the SDK), assembled from the others; `baton link` | sdk, cli |
| `fixtures/site` | the test site (popups, OTP, changed page, latency, errors) | nothing from baton |

Biome (lint + format, enforces the import rules above), vitest, Hono (+ WebSocket) for HTTP, Node's built-in SQLite +
Kysely, playwright-core. `pnpm check` = typecheck + lint + tests; `pnpm smoke` checks a host can run the browsers.

### OS interfaces (`packages/server/src/os/`)

Everything that depends on Linux sits behind small interfaces bundled in `os/platform.ts` (`Platform` / `linuxPlatform`),
apart from the rest of the server:

- `os/process-table.ts` (`ProcessTable` / `procTable`): the only place that lists `/proc` or reads `/proc/<pid>/...`,
  used by `browser/processes.ts` and `browser/watchdog.ts`.
- `browser/display.ts` (`Screen`, `Display`) and `screenLaunch` in `browser/chrome.ts`: isolates screen-specific Chrome
  flags and environment variables (currently Xvfb).
- `hooks/shell.ts` (`Shell` / `posixShell`): turns a hook command string into the program and arguments to spawn.
- `machine/source.ts` (`MachineLoadSource`) and `Platform.localAddress`: machine load sampling and the local CLI socket
  address.

`startServer`, `init.ts` and `watchdog-main.ts` take their OS adapters from `Platform` (`linuxPlatform` by default).

## Power cuts and restarts

Two different events:

- **Server process restart** (crash, update, `systemctl restart`): browsers are separate, detached processes, so
  they keep running with their pages; at start the server checks its records against the real processes and reattaches. Run
  processes do stop (they are children of the server), so an interrupted run is recovered as below; a waiting
  takeover keeps its screen. Under systemd this needs the browsers outside the service's kill scope: the unit
  uses `KillMode=process`, or baton starts browsers in their own scope (`systemd-run --user --scope`), else
  `systemctl restart` kills them with the server.
- **Power cut / reboot**: everything is gone, browsers included. Only what's on disk survives: the database,
  run files and the profiles (cookies, logins). The page each run was on is lost.

On start baton recovers:
1. **Database:** SQLite in WAL mode with `synchronous=FULL`, every state change in one transaction, so a cut
   never leaves a half-written run.
2. **Browsers:** records of dead browsers and Chrome's profile lock files (`Singleton*`) of dead browsers are
   cleaned; the profile's "didn't shut down correctly" state is reset before launch, so no restore bubble appears.
   Xvfb is started again.
3. **Interrupted runs** (they were `running`) go back in the queue and continue from their last finished step, in a
   new tab. The step that was cut off runs again, unless it is marked `once`: then its `outcome` is asked first, or
   the run stops for a takeover ([automations.md](automations.md#after-a-restart)).
4. **Resting runs:** their wake-up time is stored; if it passed during the outage they're due at once.
5. **Waiting takeovers:** the screen is gone, so they become `parked` (the screenshot from the failure is kept)
   for review and resume from a chosen step.
6. Queued runs simply stay queued. Events (`run.queued` with `recovered`, `run.parked`) fire so hooks can tell you.

## Further decisions

- Manual sessions over the limit: ask, show CPU/memory/load (from `/proc`), overflow as above.
- Recovery after an interruption: the automation decides with `once` steps; other steps repeat.
- Web UI: React + Vite.
- `eval`: for the local socket, web sessions and full tokens (full Node access); agent tokens can't use it.
