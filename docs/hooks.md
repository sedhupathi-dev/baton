# Hooks

A hook runs a shell command or calls a webhook when something happens: start an AI agent when a run needs a
takeover, post to your chat when a run fails, record finished runs somewhere.

For a short message to Slack, Teams or email there are also [channels](messages.md) (team licence).

## Where hooks come from

All three run; none replaces another.

```sh
# Global, for everything (also in the web UI: Settings → Hooks)
baton hook add --on run.needs_takeover --command /home/me/bin/takeover-agent
baton hook add --on run.done,run.failed,run.parked --webhook http://192.168.0.5:8080/baton
baton hook list
baton hook remove <id>

# For one run (default events: run.needs_takeover, run.parked, run.done, run.failed, run.stopped)
baton run upload-listing -p acct-a -i @in.json --hook-cmd ./notify.sh
baton run upload-listing -p acct-a -i @in.json --hook-url http://host/x --hook-on run.done
baton run … --no-default-hooks          # only this run's own hooks, not the global or the automation's
```

```ts
// In the automation's file: they travel with the code
export default defineAutomation({
  // …
  hooks: [{ on: ["run.needs_takeover"], command: "/home/me/bin/takeover-agent" }],
});
```

## Commands

- Run on the baton machine, as the user running baton, with `sh -c`. Automation hooks run in the automation's
  folder; others in `BATON_HOME`.
- The event comes as JSON on stdin: `{ "id": 42, "at": "…", "type": "run.needs_takeover", "subject": "r_…",
  "data": { … } }`.
- Environment: `BATON_EVENT`, `BATON_RUN_ID` (for run events) and `BATON_HOME`, so `baton …` inside the command
  reaches this server through its socket, with no sign-in.
- Output goes to the run's `hooks.log` (or `BATON_HOME/hooks.log`). A command may run up to 2 hours; it keeps
  running if the server restarts.

Example, starting an agent on a takeover (`examples/hooks/takeover-agent.sh`):

```sh
#!/bin/sh
exec my-agent -p "Baton run $BATON_RUN_ID needs a takeover. Read docs/agents.md in the baton repo, then claim the \
run, look at the page, fix what's wrong and resume it. If you can't fix it safely, park it with a reason." \
  < /dev/null
```

`my-agent` stands for your agent's command: put its name there, with whatever options it needs to take a prompt and
run without a person.

## Webhooks

A POST of the event as JSON (`content-type: application/json`), retried 3 times (after 1 s, 5 s, 25 s) on failure.
When the Baton server stops, a call that hasn't got through yet is given up, and `hooks.log` says so.
Results are written to `hooks.log`.

## Events

| Event | When |
|---|---|
| `run.queued`, `run.started` | Queued (also again after a restart); its process started |
| `run.step` | A step started |
| `run.needs_takeover` | Stopped for a person or an agent (fires again, with `again: true`, when an agent's claim runs out, or when the run was solved but couldn't be resumed). `resumesWhenSolved: true` in its data: the run goes on by itself once its `until` check passes, so a hook may wait a few minutes before calling for help. `atEnd: true`: it did all its items and waits to be looked at (`--handover-at-end`), nothing went wrong |
| `run.control_requested`, `run.claimed`, `run.released`, `run.resumed` | Control changing hands |
| `run.resting`, `run.woke` | A break started; it's over |
| `run.parked`, `run.done`, `run.failed`, `run.stopped` | How it ended (for now) |
| `browser.opened`, `browser.closed`, `browser.gone` | A profile's browser |

`baton events --follow` shows them as they happen.
