# Running automations

## From the CLI

```sh
baton run upload-listing --profile acct-a --input @listings.json            # queue it, print its id
baton run upload-listing -p acct-a -i @listings.json --wait                  # follow it until it ends
baton run upload-listing -p acct-a -i '{"listings":[]}' --priority 5 --at 09:30
baton run upload-listing -p acct-a -i @listings.json --pace careful         # slower typing and pauses (brisk, normal, careful)
baton run upload-listing -p acct-a -i @listings.json --handover-at-end     # wait on the last page for a look, then finish
cat listings.json | baton run upload-listing -p acct-a -i -                  # input from stdin
```

`--wait` exits with 0 when the run is done, 4 when it stops for a takeover, 1 otherwise, so scripts can tell.

`--handover-at-end` (in the web UI: "Hand over at the end") is for checking an automation: when the run would
finish, it waits for a takeover instead, on its last page with the browser open, so a person or an agent can look
around (`baton page snapshot`, `page eval`). Nothing went wrong, so the web UI shows it as done and waiting.
`baton resume` finishes it (done, with its result); `--item <n>` runs an item again first. If nobody comes within
the takeover timeout, it finishes by itself.

```sh
baton runs list                                   # newest first: status, priority, what it's doing or waiting for
baton runs list --status "needs takeover"         # or queued, running, resting, parked, done, failed, stopped
baton runs list --active                          # only runs under way (queued, running, resting, needs takeover)
baton runs list --since 24h --limit 20            # a page of 20 from the last day; then --before <id> as printed
baton runs show <run>                             # where it is, why it stopped, its files, its result
baton runs log <run> --follow                     # the log as it grows, until the run ends
baton runs priority <run> 10                      # change a queued or resting run's priority
baton runs stop <run>
baton events --follow                             # everything that happens, as it happens
```

Add `--json` to any command for machine-readable output.

## From the web UI

Runs → **Start a run**: pick the automation and the profile, give the input as JSON (the dialog shows what the
input looks like), and optionally expand **Schedule & pacing options** for priority, start time, [pace](automations.md#pace),
and "Hand over at the end". The run page shows its status, steps, screenshots, the page as text after a failure,
the log, and the controls (stop, take control, resume, plus inline **Edit schedule** for queued or resting runs).
Its header shows the time that fits the status ("started 5m ago", "ended yesterday 23:10"); hover over it, focus it
or tap it for the exact queued, started and ended times, which can be selected and copied. The arrow at the top goes
back to where you came from (a filtered runs list stays filtered).

The Runs page shows the runs under way (needs takeover, running, resting, queued) at the top, all of them however
old, and below them the ended and parked runs from a period you pick (the last 24 hours by default; last hour, 7 or
30 days, all time), 50 to a page with Newer and Older. The status filter picks from one of the two lists.

## From a script

```ts
import { localClient, startRun } from "@thirailabs/baton";
import uploadListing from "./upload-listing.ts";

const baton = localClient();                         // the server on this machine (BATON_HOME, or ~/.baton); no token
const run = await startRun(baton, uploadListing, "acct-a", { listings: [{ title: "Brass lamp", price: 450 }] });
const end = await run.finished();                   // polls until it ends: done, needs takeover, failed…
if (end.status === "done") console.log(end.result?.created);   // typed from the automation's `result`
```

The input is checked against the automation's schema at compile time. From another machine, use
`createClient({ url, token })` with the remote API turned on ([api.md](api.md)).

## Run statuses

| Status | Means |
|---|---|
| queued | Waiting to start (see "why it waits" in `runs list` or the Runs page). |
| running | Its script is working in its tab. |
| resting | On a break (`rest`): no process, browser let go; queued again at its wake time. |
| needs takeover | Stopped on a screen for a person or an agent; the tab is kept. Or, held at the end, done with its items and waiting to be looked at. See [takeover.md](takeover.md). |
| parked | Given up for now: tab closed, browser let go; can be resumed later. |
| done / failed / stopped | Finished, couldn't go on (bad input, the file doesn't load), or stopped by hand. |

## The queue

When a browser slot frees up, the next run is chosen by:

1. **Priority:** higher first. A whole number from −100 to 100; default from the profile's (or group's)
   `defaultPriority`, usually 0. Negative means "after the normal work".
2. **Runs that already started** go before new ones at equal priority (waking from a rest, re-queued after a
   restart, resumed from parked), so started work finishes first.
3. **Oldest** first.

A run only starts when its start time (`--at`) has come, its profile allows it (next section), and a browser is
free: its profile's browser is already open, fewer than `maxBrowsers` are open, or an idle browser nobody is using
can be closed to make room. Running runs are never stopped to make room for anything.

## Sharing a profile

The group's `runsPerProfile` setting decides how many runs one profile takes at once:

- `one-at-a-time`: one run per profile.
- `one-per-site` (default): runs share the profile when their automations' `sites` don't share a domain, each in
  its own tab; otherwise they take turns.
- `unrestricted`: any number at once.

Runs that are resting or waiting for a takeover keep their place: while an account takes a break, nothing else
works on it.

## Logs and files

Each run has a folder (`~/.baton/runs/<id>/`):

| File | |
|---|---|
| `log.jsonl` | The run's whole story: steps starting, your `log` lines, what the automation printed, takeovers, rests, how it ended. `baton runs log`. |
| `failed-<step>.png`, `failed-<step>.aria.txt`, `failure.json` | Saved when a step fails: the screen, the page as text, the error and URL. |
| `console.jsonl` | The page's console errors and failed requests. |
| `hooks.log` | What hooks printed. |
| `<name>.png` | Your `screenshot(name)` calls, and `takeover-*.png` from `baton page screenshot`. |

Run folders and events are deleted after `retentionDays` (failed runs are kept twice as long).
