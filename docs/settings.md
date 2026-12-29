# Profiles, groups and settings

- A **profile** is one browser with its own cookies and logins, usually one account on a site. Its data lives in
  `BATON_HOME/profiles/`; deleting a profile moves it to the trash (restorable until `retentionDays`).
- A **group** holds profiles that share settings. Every profile is in exactly one group.

Settings are changed in the web UI (Settings, a group's **Settings** page from Profiles, or a profile's page) or the CLI; both do the same.

```sh
baton config get                                   # global settings and their values
baton config set maxBrowsers=3 takeoverTimeoutMin=60
baton config unset takeoverTimeoutMin              # back to the default
baton group set team runsPerProfile=one-at-a-time
baton profile set acct-a defaultPriority=5
baton profile show acct-a                          # each setting's value and where it comes from
```

## Settings for profiles (per profile, per group, or global)

A profile's own value wins, then its group's, then the global one, then the default.

| Setting | Default | Means |
|---|---|---|
| `runsPerProfile` | `one-per-site` | How many runs share one profile: `one-at-a-time`, `one-per-site` (runs whose automations' `sites` don't overlap), `unrestricted`. |
| `defaultPriority` | 0 | Priority of new runs (−100 to 100, higher first). |
| `takeoverTimeoutMin` | 30 | Minutes a run waits for a takeover with nobody in control before it's parked; `null` = never. |
| `idleCloseMin` | 15 | Minutes a browser stays open with nobody using it; 0 = close at once. |
| `windowSize` | `1920,1080` | The browser window, `width,height`. |
| `redactSelectors` | `[]` | CSS selectors (at most 50) of what [pictures](secrets.md#pictures) cover. Global, group and profile **add up**. On the CLI as JSON: `'redactSelectors=[".account-number"]'`. |
| `agentAccess` | `full` | What [agent tokens](agents.md#agent-tokens) may do with the profile: `full`, `fix` (only take over runs that wait for help) or `none` (not see it). |
| `about` | not set | What the profile is for, at most 500 characters. Agents choose a profile by it. Per profile or group only, not global. |

## Which profiles agents may use

Say what each profile is for, and how far agents may go with it:

```sh
baton profile set acct-a agentAccess=fix 'about=Account A: listings and orders. Not for browsing.'
baton profile set browsing agentAccess=full 'about=General browsing, not signed in anywhere'
baton config set agentAccess=none                  # every profile that doesn't say otherwise, new ones too
```

| `agentAccess` | Agent tokens may |
|---|---|
| `full` | Start and stop runs, open the profile's browser, take over any run. |
| `fix` | See its runs; take over, resume or park an automation's run that waits for help; resume a parked one. Not start or stop runs, not take one from a working script or end its break early, not open the browser, not use one a person opened by hand. |
| `none` | Nothing: the profile and its runs aren't listed, and calls about them are refused. Giving back a run they hold still works. |

- `about` only guides an agent; `agentAccess` is enforced by the server, for every call with an agent token.
- With `fix`, an agent that holds a waiting run controls that run's page, signed in as the profile is, and can open
  other pages in it. It may also choose the step or item to resume at, so a step can be done again. Use `none` where
  that is too much.
- It limits agent tokens only: not people, not full tokens, and not a program that runs as Baton's own user on the
  same machine without a token.
- A change applies to the next call, also for a run an agent already holds. Runs of a deleted profile are closed to agents.

## A proxy for a profile

A network setting for a profile or a group: its browser then reaches the internet through your proxy. Setting or
changing it needs a [team licence](licence.md); admins and developers can, operators and agent tokens neither set nor
see it. There is no global proxy.

| Setting | Means |
|---|---|
| `proxy` | `http://`, `https://` or `socks5://`, a host and a port, e.g. `http://proxy.example.com:8080`. IPv6 addresses go in brackets. No name or password in it. |
| `proxySecret` | Name of a [secret](secrets.md) whose value is `name:password`. Leave it unset if the proxy asks for none. Chrome can't give one to a SOCKS5 proxy, so that's refused. Whoever may set a proxy can send the named secret to it (see [what a role doesn't protect from](users.md#what-a-role-doesnt-protect-from) for developers). |
| `proxyBypass` | Hosts reached without the proxy: `app.example.com`, `*.example.net`, an IPv4 address or `[IPv6]`. No ports or ranges. |

```sh
printf 'name:password' | baton secret set proxy-login --group team --stdin
baton group set team proxy=http://proxy.example.com:8080 proxySecret=proxy-login
baton profile set acct-a 'proxyBypass=["app.example.com"]' proxy=http://proxy.example.com:8080
baton profile unset acct-a proxy               # also removes its proxySecret and proxyBypass
baton profile open acct-a                      # says which proxy it goes through
```

The three belong together and come from one level: a profile with its own `proxy` doesn't take `proxySecret` or
`proxyBypass` from its group, so a group's password is never sent to another proxy. A profile can't switch its group's
proxy off; move it to another group for that.

With an `http://` proxy the name and password cross the network readable, so prefer `https://` when the proxy offers
it.

A stored password isn't sent to a new address by accident: a change of the proxy's scheme, host or port where
`proxySecret` is set must set `proxySecret` again (to send it there) or unset it first. The web UI asks which.

```sh
baton profile set acct-a proxy=https://new.example.com:8443 proxySecret=proxy-login   # the password goes there too
baton profile unset acct-a proxySecret                                                # or drop it, then set the proxy
```

**The browser never goes around its proxy.** When the proxy can't be used, the browser doesn't open, or its pages fail:

| What happens | Result |
|---|---|
| The secret is missing, deleted, unreadable or not `name:password` | The browser doesn't open; a run fails with the reason in its log. |
| The proxy refuses the password, or doesn't answer while there is one | The same. |
| The proxy drops the connection on a wrong password instead of refusing it | This can't be told apart from a proxy that takes the password: the browser opens and pages fail. |
| The proxy doesn't answer and asks for no password | The browser opens and pages fail. |
| The browser command (`browserExecutable`) sets proxy options of its own | Don't: set none there. Baton notices some (a `--proxy-server` or bypass list added by a command that ends with `exec`ing Chrome, after its arguments: the browser doesn't open, and no password is sent), not all (not a command that stays running around Chrome, `--proxy-pac-url` or `--no-proxy-server`). |
| The licence ends or is removed | The proxy that's set goes on being used. It can be removed, but not set or changed. |
| The server restarts | An open browser keeps running and keeps using the proxy. |
| A proxy is set while the profile's browser is open | It applies when the browser opens next. One nobody uses is opened again when it's next asked for. One in use and going out directly takes nobody new: close it first (runs wait). It can still be watched in the live view, so that a run waiting for a person can be solved; an unused one can't. |
| The proxy, its bypass list or password changes, or the profile moves, while its browser is unused | Nobody can watch that browser any more; it's opened again when it's next asked for. Also when the proxy was removed. |

**When it applies.** A change applies when the browser opens next; the profile's page says so while one is open. That
includes a changed password: a browser nobody uses is opened again when it's next asked for, also after a restart of
the server (which forgets what the browser signed in with). One in use is left alone.

**Baton's own connection check** (after a step times out, and while waiting for a dropped connection, see
[automations](automations.md#when-the-connection-drops-network)) goes through the browser too, from a hidden tab that
sends no cookies. A proxy that's down, refuses, or answers 5xx for the site counts as no connection.

**What goes through it:** pages, popups, frames, workers, WebSockets, downloads and Chrome's own requests. Names are
looked up by the proxy, not on this machine. WebRTC sends no UDP (so calls in such a profile use TCP through the proxy, or
fail), and QUIC is off.

**What doesn't:**

- `localhost` and loopback addresses (`127.0.0.1`, `[::1]`), which never leave the machine. A proxy elsewhere couldn't
  reach them. Link-local addresses (`169.254.…`) don't work at all, unless listed in `proxyBypass`.
- The hosts in `proxyBypass`.
- **Your automation's own code.** `fetch` and other network libraries in a script run in Node, not in the browser.
  Playwright's `page.request`, `context.request` and `route.fetch()` do too, so in a run on a proxied profile they
  throw; make the request from the page (`page.evaluate(() => fetch(…))`). A script that makes a browser context of its
  own with another proxy, or connects to the browser over CDP to change it, does what it says.
- A browser extension installed in the profile that sets a proxy, or a Chrome policy on the machine, takes precedence
  over this setting. Don't install either.

**Extra browser contexts.** With `proxySecret`, the password is given to the profile's own context, the one runs, the
live view and agents use. A context made by a script (`browser.newContext()`) isn't given it: its requests are refused by
the proxy.

**How the password gets there.** When the browser opens, the server sends one request (to `proxy-check.invalid`, a name
that doesn't exist) through the proxy, answers its challenge over CDP, and Chrome keeps the password in memory. It's in
no command line, environment, file or log, and the API never returns it. Each sign-in is recorded as a `secret.used`
event with the profile and the proxy's address. Wherever it would show up in a run's output it's
`[secret]`. Chrome's background requests (updates and the like) aren't given it and are refused by the proxy. If the
password changes at the proxy while the browser is open, pages fail until the secret is changed and the browser opened
again. Like every secret of a profile,
the one named here can be read by its scripts with `ctx.secret`; leave its sites empty so it can't be filled into a page.

## Global settings

| Setting | Default | Means |
|---|---|---|
| `maxBrowsers` | 2 | Most browsers open at once. Runs only start below it; a person opening a browser by hand may go over after being asked (the web UI shows the machine's load). |
| `displayMode` | `auto` | Where newly opened browsers draw: `auto` (`xvfb` on Linux), `xvfb` (virtual display), `window` (normal desktop window on X11 or Wayland), or `headless` (no screen or window; live view still works, though some sites treat headless browsers differently). Applies to browsers opened from then on. |
| `browserExecutable` | `null` | Chrome or Chromium to use; `null` finds one on the PATH. |
| `manualIdleMin` | 30 | Minutes a browser opened by hand stays open when nobody uses it. |
| `orphanCloseMin` | 10 | If the server is gone this long, a watchdog closes its browsers. |
| `retentionDays` | 14 | Days to keep run folders, events, trashed profiles, uploads and downloads (failed runs: twice as long). Uploads and downloads of a profile with a run that hasn't ended stay. If `BATON_HOME/uploads` or `downloads` is itself a symbolic link, baton doesn't clean it up or count it in `baton status`; to use another disk, move all of `BATON_HOME`. |
| `auditDays` | 365 | Days the [audit log](audit.md) keeps an entry (30 at least, 36500 at most). Apart from `retentionDays`. |
| `linkMinutes` | 60 | Minutes a [takeover link](links.md) can be used for after it was made (at most 1440). |
| `linksWithoutSignIn` | `false` | A takeover link's button gives control of its run without an account ([links.md](links.md#without-a-sign-in)). |
| `claimIdleMin` | 30 | Minutes an agent's claim on a run lasts without a command. |
| `agentUploadDir` | `null` | Absolute folder path that agent tokens may upload files from (`null` disables uploads for agent tokens). Paths are checked with `realpath` so symlinks and `..` cannot escape it. Cannot be `BATON_HOME`, inside it, or a folder above it. |
| `remoteApi` | `false` | Answer API calls with a token from other machines (see [api.md](api.md)). Off: only the web UI uses the network port. |
| `remoteApiFromInternet` | `false` | Also answer tokens from outside the local network, through a trusted proxy; needs `remoteApi` too ([remote-access.md](remote-access.md)). |
| `mcpOverNetwork` | `false` | Answer MCP clients at `/api/mcp`, with agent tokens only; from other machines `remoteApi` (and from outside `remoteApiFromInternet`) applies too ([mcp.md](mcp.md#over-the-network-apimcp)). |
| `sessionIdleDays` | 30 | Days a signed-in browser may go unused before it is signed out (from outside the local network at most 7). |
| `sessionMaxDays` | 90 | Days after signing in that a browser has to sign in again (from outside at most 30). |

The listen address and port are set with `baton init` (stored in `BATON_HOME/server.json`), not here; so are
`trustedProxies` and `publicUrl`, which are edited in that file ([remote-access.md](remote-access.md)).
