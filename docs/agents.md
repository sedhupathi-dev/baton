# Taking over a baton run (for AI agents)

A baton run is an automation working through named steps in a real browser. When a step meets something it
doesn't expect, the run stops on that screen with status `needs takeover` and waits. Your job: take control, see
what's wrong, fix the screen, and hand the run back to its script at the right step. Only one party controls a
run at a time; while you hold it, nobody else (script or person) can act on its tab.

Run every command on the baton machine (or over ssh: `ssh <host> baton …`). Add `--json` for exact output.
For MCP clients, use `baton mcp` instead of calling the CLI directly — see [mcp.md](mcp.md).

## 1. Understand the run

```sh
baton runs show <run> --json        # status, step, reason, error and URL, unfinishedStep, files
baton automation show <automation>   # its steps (in order), which are "once", its takeover actions
baton runs log <run>                 # what the script did before it stopped
```

`reason` says why it stopped (a thrown error, or the script handing over on purpose, e.g. a sign-in screen).
`solveCheck` not null: the run goes on by itself once its problem is solved (a person signing in, say). While you
hold it, baton doesn't check; release it if a person has to do the rest.
`unfinishedStep` is the step that started and didn't finish. A step marked **once** (a submit, a payment) must
not be repeated blindly: check whether it already happened before you resume at it.

## 2. Take control

```sh
export BATON_CLAIM=$(baton takeover claim <run> --as <your name>)
```

The claim ends after 30 minutes without a command (the run then waits for someone else). If the run is still
running, `--when step` (default), `--when item`, `--when end` (after the last item, on its last page) or `--when now`
asks the script to hand over. A run held at the end has done its work: `baton resume` finishes it.

Which profile to use, if nobody said: `baton profile list --json` gives each one's `about` (what it's for) and
`agentAccess` (`fix`: you may only take over its runs that wait for help). If none clearly fits, ask the person; a
profile may be signed in to a real account.

No run, but you need a page (to look at a site, or check what an automation left behind)?
`export BATON_CLAIM=$(baton takeover start <profile> --url <url> --as <your name>)` opens one as a manual run you
control (it prints the run id too); `baton resume <run>` ends it.

## 3. Look and fix

```sh
baton page snapshot <run>            # full accessibility tree with [ref=...] ids (capped at 40,000 chars)
baton page snapshot <run> --usable   # shorter view: interactive elements, frames, headings, dialogs, alerts, compact rows
baton page snapshot <run> --usable --changes  # only what changed since the last snapshot of this view
baton page snapshot <run> --within <ref>      # only that part of the page
baton page screenshot <run>          # prints the path of a PNG, if you can view images
baton page click <run> --ref <ref>   # or --role button --name "Maybe later"
baton page fill <run> "Brass lamp" --label "Title"
baton page fill-secret <run> login-password --label "Password"
baton page secrets <run>             # secret names and allowed sites available to fill in this run
baton page select <run> "Blue" --label "Colour"
baton page press <run> Escape
baton page goto <run> https://app.example.com/listings
baton page upload <run> ./photo.png --label "Photo"
baton page eval <run> 'return await page.locator("h1").textContent()'
baton page action <run> <name>       # one of the automation's own takeover actions
baton page batch <run> @commands.json # 1–20 commands in one call (or - for stdin)
```

Find elements by `--ref` (from `snapshot`), by role and name (`--role button --name "Save"`), by `--label`, by
`--text`, or by `--selector`. Add `--exact` for exact names, `--nth <n>` to pick one of several (not with `--ref`).
A ref is tied to the current claim and page/frame; if the element is gone or the page/frame reloaded, it fails at
once so you can take a new snapshot. A command that can't be done fails with `page_failed` and says why; nothing
else changes. `batch` stops at the first failure, returns how many succeeded and the last snapshot, and exits 1.

## 4. Hand back, or give up

```sh
baton resume <run>                   # go on at the unfinished step (a once step's outcome is checked first)
baton resume <run> --from <step>     # go on exactly at this step, for the current item
baton resume <run> --item <n>        # skip to another item (0-based)
baton takeover release <run>         # give control back without resuming; the run waits for someone else
baton park <run> --reason "<what a person must do>"   # give up for now; the browser is freed
```

Resume continues **in the same tab**, so leave the page where the step you resume at expects it.

## Rules

- Never type passwords, one-time codes or payment details, never solve a CAPTCHA, never accept terms for anyone.
  For stored site passwords, fill them by name with `fillSecret` (never type them directly); otherwise park the
  run with a reason that says what a person must do.
- Don't repeat a `once` step unless you've checked it didn't happen.
- If you aren't sure the run can go on correctly, park it rather than guess.

## Agent tokens

An agent token stays limited whoever made it, including an admin, and stops working when the user who made it is
disabled or deleted ([users.md](users.md)).

Create a limited token for an agent with `baton token create <name> --agent` and pass it in `BATON_TOKEN` (with
`BATON_URL` from another machine, or without `BATON_URL` on the same machine to send it over the local socket).

An agent token can check server status, list profiles and automations, list/start/stop/show runs (with `input`,
`state`, and saved `error` details omitted), list fillable secret names for a run (`runs.secrets`),
claim/touch/release/resume/keep/park takeovers, start manual runs to `http(s)` URLs, read run logs and automation
stats, and run safe page commands (`snapshot`, `click`, `fill`, `fillSecret`, `select`, `press`, `goto` to `http(s)`, and
`upload` from `agentUploadDir`).

How far it may go with each profile is the profile's `agentAccess`: everything above (`full`, the default), only
taking over runs that wait for help (`fix`), or nothing (`none`). See
[which profiles agents may use](settings.md#which-profiles-agents-may-use).

An agent token cannot read or change settings, groups, profiles, browsers, hooks, secrets, tokens, trash, events,
disk use, automations, run schedules, run files (except its own pictures, below), or the live view. It cannot pass `hooks` or
`noDefaultHooks` to `runs.start`, cannot run `eval` or `action`, and cannot read or act on tabs
whose URL is not `http(s)` or `about:blank`. It can take a `screenshot` of a run it controls, with secrets
covered, and download it ([pictures](secrets.md#pictures)).

Note:
- If the profile has stored secrets, pick elements by ref or by their full name (no CSS selectors), and change text
  with `fill`, not with keys: see [secrets.md](secrets.md#in-a-takeover-fillsecret).
- Page command results mask stored secret values (and filled password fields show `[secret]`), though a site can
  still reveal a value in a way Baton doesn't recognise (in pictures, or cut in pieces). Run logs, reasons, results
  and every other answer to an agent token are masked too: see [secrets.md](secrets.md#whats-masked).
- On the same machine under the same user account, an agent could still open `BATON_HOME/baton.sock` without a
  token or read `BATON_HOME` directly, so there an agent token only prevents accidents. It is a real security
  boundary only when the agent runs on another machine or under a separate user account.
