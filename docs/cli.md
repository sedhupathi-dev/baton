# CLI reference

`baton <command> [--json]`. On the baton machine the CLI talks to the server through its socket, with no sign-in
(or with `BATON_TOKEN` if set, e.g. an agent token for `baton mcp`; set but empty is an error); from elsewhere, use ssh (`ssh <host> baton …`),
or `baton login --url` with the remote API on ([api.md](api.md)).

`--json` prints machine-readable output. Exit codes: 0 ok, 1 error, 2 wrong usage, 3 the browser limit was reached,
4 the run needs a takeover (`run --wait`).

On the server machine: `baton init` (listen address, port, admin password) and `baton serve` (start the server).
`baton link [dir]` (no server needed) links `<dir>/node_modules/@thirailabs/baton` to this baton, so automation files
there can import it ([automations.md](automations.md)); it links to `BATON_PACKAGE` when set (the NixOS module sets a
path that stays the same across updates).

## Connecting

| Command | Does |
|---|---|
| `baton login --url <url> [--user <name>] [--name <token name>]` | Sign in to a baton server on another machine (its remote API must be on); not needed on the server itself. Asks for your name if the server has more than one user |
| `baton logout` | Revoke this CLI's token and forget it |
| `baton status` | Server version, browsers in use, runs under way (by status, and when the next waiting one is due), whether MCP over the network is on, machine load, disk use (the two largest parts of `BATON_HOME`, and what's free) |

## Settings

| Command | Does |
|---|---|
| `baton config get` | Global settings and their values |
| `baton config set <key=value>...` | Change global settings (e.g. maxBrowsers=3) |
| `baton config unset <key>...` | Go back to the default for these global settings |

## Groups

| Command | Does |
|---|---|
| `baton group list` | All groups |
| `baton group create <name> [key=value...]` | Create a group, optionally with settings |
| `baton group show <name>` | One group and its settings |
| `baton group set <name> <key=value>...` | Change a group's settings |
| `baton group unset <name> <key>...` | Remove group settings so the global value applies |
| `baton group delete <name>` | Delete an empty group |

## Profiles and their browsers

| Command | Does |
|---|---|
| `baton profile list [--group <name>]` | All profiles (or one group's) |
| `baton profile create <name> --group <group> [key=value...]` | Create a profile in a group |
| `baton profile show <name>` | One profile, its browser, and where each setting comes from |
| `baton profile set <name> <key=value>...` | Change a profile's own settings |
| `baton profile unset <name> <key>...` | Remove profile settings so the group's value applies |
| `baton profile move <name> <group>` | Move a profile to another group |
| `baton profile delete <name>` | Move a profile (and its logins) to the trash |
| `baton profile open <name> [--over-limit]` | Open the profile's browser (asks first when every browser slot is in use; says which [proxy](settings.md#a-proxy-for-a-profile) it goes through) |
| `baton profile close <name> [--force]` | Close the profile's browser (--force even while a run uses it) |
| `baton browser list` | Open browsers |

## Trash

| Command | Does |
|---|---|
| `baton trash list` | Deleted profiles waiting to be purged |
| `baton trash restore <id>` | Bring a deleted profile back |
| `baton trash delete <id>` | Purge one deleted profile now |
| `baton trash empty` | Purge every deleted profile now |

## Automations

| Command | Does |
|---|---|
| `baton automation add <file>` | Register an automation file (a path on the server's machine) |
| `baton automation list` | Registered automations |
| `baton automation show <name>` | One automation: its file and steps |
| `baton automation reload <name>` | Read the automation's file again |
| `baton automation remove <name>` | Forget an automation (its file stays) |

## Runs

| Command | Does |
|---|---|
| `baton run <automation> --profile <name> [--input <json>\|@file\|-] [--request-key <key>] [--priority <n>] [--at <HH:MM\|time>] [--pace brisk\|normal\|careful] [--wait] [--handover-at-end] [--hook-cmd <cmd>] [--hook-url <url>] [--hook-on <events>] [--no-default-hooks]` | Queue a run; `--request-key` makes retries idempotent (remembered as long as the run exists); --wait follows it until it ends (exit 0 done, 4 needs takeover, 1 otherwise); --handover-at-end waits for a takeover on its last page instead of finishing |
| `baton runs list [--status <status>] [--active] [--automation <name>] [--profile <name>] [--since <24h\|7d\|time>] [--limit <n>] [--before <run id>]` | Runs, newest first, a page at a time (`--before` with the id it prints for the next page) |
| `baton runs priority <id> <n>` | Change a queued or resting run's priority (higher runs first, -100 to 100) |
| `baton runs show <id>` | One run: status, where it stopped and why, its files, and one line per takeover (`not recorded` for older runs) |
| `baton runs log <id> [--follow]` | A run's log; --follow keeps printing until it ends |
| `baton runs stop <id>` | Stop a queued, running or waiting run |
| `baton stats [<automation>] [--days <n>]` | Per-automation run statistics over the last 1–90 days (default 30), excluding baton's own `manual` runs |

In statistics, a takeover `via` `web` counts as a person and `via` `cli` or `remote` counts as an agent (even when a
person uses the CLI). A run's duration for the median is the time from its first start to its end, waiting included,
while `Total` on the run page is the sum of its recorded spans (`running`, `waiting`, `controlled`, `resting`) — they
differ when a run was parked or queued again in between. `pageCommands` counts commands that worked; failed commands
and their text are not counted, and in a batch only the commands that completed (`done`) are counted.

## Takeovers

| Command | Does |
|---|---|
| `baton takeover claim <run> [--as <name>] [--when step\|item\|end\|now]` | Take control of a run; prints the claim id (export BATON_CLAIM=…). A running script hands over after this step (default), this item, at the end (after the last item), or now |
| `baton takeover start <profile> [--url <url>] [--as <name>]` | Open a tab in the profile's browser (at the URL) as a manual run you control, for the page commands without an automation; prints the claim id. `baton resume <run>` ends it |
| `baton takeover release <run> [--claim <id>]` | Give control back: the run waits for someone else |
| `baton resume <run> [--from <step>] [--item <n>] [--claim <id>]` | Hand a waiting or parked run back to the script (default: the step that didn't finish); a run held at the end finishes, --item runs an item again |
| `baton park <run> [--reason <text>] [--claim <id>]` | Give a waiting run up for now: its tab closes, its browser is let go; resume it later |

Takeover links ([links.md](links.md); team licence):

| Command | |
|---|---|
| `baton takeover-link <run>` | Make a link for a waiting run and print its address, which isn't shown again |
| `baton takeover-link list` | Links that can still be used or are in use (admins) |
| `baton takeover-link revoke <id>` | End a link and its session (admins) |

## Page tools (while you hold a run)

| Command | Does |
|---|---|
| `baton page snapshot <run>` | The run's page as text: roles, names, values, and element refs (for agents) |
| `baton page screenshot <run> [--full]` | A picture of the run's tab; prints where it was saved |
| `baton page click <run> (--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]` | Click an element in the run's tab |
| `baton page fill <run> <value> (--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]` | Type a value into a field (replacing what's there) |
| `baton page fill-secret <run> <secret> (--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]` | Fill a stored secret by name into a password field on one of its allowed sites |
| `baton page secrets <run>` | List secret names and allowed sites that can be filled in this run |
| `baton page select <run> <option> (--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]` | Choose an option of a <select> by its text |
| `baton page press <run> <key> [(--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]]` | Press a key (Enter, Escape, Tab, Control+A…), optionally in an element |
| `baton page goto <run> <url>` | Open a URL in the run's tab |
| `baton page upload <run> <file>... (--ref <ref> \| --role <role> [--name <name>] \| --label <label> \| --text <text> \| --selector <css>) [--exact] [--nth <n>]` | Give files (on the baton machine) to a file input |
| `baton page eval <run> <code>\|-` | Run code with `page` and `context` in scope (an async function body); prints what it returns |
| `baton page action <run> <name>` | Run one of the automation's takeover actions |
| `baton page batch <run> <@commands.json\|->` | Run 1 to 20 page commands in order, stopping at the first that fails (exit 1 when one failed) |

## Hooks

| Command | Does |
|---|---|
| `baton hook add --on <event,...> (--command <shell command> \| --webhook <url>)` | Add a global hook: a command (event JSON on stdin) or a webhook on these events |
| `baton hook list` | Global hooks |
| `baton hook remove <id>` | Remove a global hook |

Messages to Slack, Teams and email ([messages.md](messages.md); admins, team licence):

| Command | What it does |
|---|---|
| `baton channel add <name> --kind slack\|teams\|email [--on <event,...>] [--group <g>]... [--profile <p>]... [--takeover-link] [--stdin] [--host <h> --from <a> --to <a>... --port <n> --security starttls\|tls --user <u>]` | Add a channel; asks for the webhook address or mail password (or reads it with `--stdin`) |
| `baton channel list` | Channels, their state and last failure |
| `baton channel test <name>` | Send a test message now |
| `baton channel pause <name>` / `resume <name>` / `remove <name>` | Stop, start again, or remove a channel |

## Secrets

| Command | Does |
|---|---|
| `baton secret set <name> [--group <group> \| --profile <profile>] [--site <origin>]... [--stdin \| --sites-only]` | Store or update an encrypted secret (prompts without echo, or reads from `--stdin`; `--sites-only` without `--site` removes all sites; never pass the value as an argument) |
| `baton secret list [--group <group> \| --profile <profile>]` | List secrets visible in a scope (own and inherited, without values) |
| `baton secret delete <name> [--group <group> \| --profile <profile>]` | Delete a secret from a scope |

## Licence

See [Licence](licence.md). Agent tokens can't use these.

| Command | Does |
|---|---|
| `baton licence` | The licence's state, holder, seats and dates (`baton status` adds one line when there's a licence) |
| `baton licence set <key \| ->` | Save a licence key (`-` reads it from standard input); refused unless it's valid now |
| `baton licence remove` | Remove the licence |

## Audit log

See [Audit log](audit.md). Admins, with a team licence.

| Command | Does |
|---|---|
| `baton audit [list]` | The entries, newest first (`--since`, `--until`, `--user`, `--action`, `--target`, `--limit`, `--before <id>`) |
| `baton audit export [--format jsonl\|csv] [--out <file>]` | The entries as JSON lines (default) or CSV, to standard output or a new file (same filters, without `--limit` and `--before`) |
| `baton audit check` | Check the hash chain and print the last hash; exit code 1 if it's broken |

## Tokens

| Command | Does |
|---|---|
| `baton token list` | API tokens and their scope (`full` or `agent`) |
| `baton token create <name> [--agent]` | Make a token for a script or an agent (`--agent` limits its rights; shown once) |
| `baton token revoke <id>` | Revoke a token |

## Users

Admins only, except changing your own password. See [users.md](users.md).

| Command | Does |
|---|---|
| `baton user list` | Who can sign in, with which role, and who is disabled |
| `baton user add <name> <admin\|developer\|operator>` | Add a user (needs a team licence); the password is asked for, or read from standard input |
| `baton user role <name> <role>` | Change a role; signs that user's browsers out |
| `baton user disable <name>` / `baton user enable <name>` | Stop a user and their tokens, or let them in again |
| `baton user password <name>` | Set a password; your own asks for the current one first |
| `baton user delete <name>` | Delete a user and their tokens; runs keep the name |

## Events

| Command | Does |
|---|---|
| `baton events [--after <id>] [--limit <n>] [--follow]` | What happened recently (runs, takeovers, browsers…); --follow keeps printing new events |

## MCP

| Command | Does |
|---|---|
| `baton mcp [--only <a,b>] [--no-takeover] [--as <name>]` | Run an MCP server over stdio exposing loaded automations and takeover tools ([mcp.md](mcp.md)) |

Page tools find elements by `--ref` (from `snapshot`), `--role` with `--name`, `--label`, `--text` or `--selector`;
add `--exact` for exact names, `--nth <n>` to pick one of several (not with `--ref`). They need your claim:
`--claim <id>`, or `export BATON_CLAIM=$(baton takeover claim <run>)`. See [agents.md](agents.md).
