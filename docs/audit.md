# Audit log

Baton writes down who did what: sign-ins, changes, secrets used, runs started and stopped, who took control of a run
and what they did there, and who watched a live view. It is **written always**, with or without a licence.
**Reading, exporting and checking it takes an admin and a [team licence](licence.md).**

```sh
baton audit                                  # newest first
baton audit --since 7d --user olive          # also --until, --action, --target, --limit, --before <id>
baton audit export --format csv --out audit.csv
baton audit export > audit.jsonl             # JSON lines, the format that can be checked
baton audit check                            # says the first broken place, or the last hash
```

## An entry

| Field | |
|---|---|
| `id` | Rising by one. |
| `at` | When, in UTC. |
| `user` | The user's name. Empty for the server machine's owner, a script and Baton itself. |
| `via` | `web`, `cli`, `token:<name>`, `link:<id>` (the session of a [takeover link](links.md)), `script` or `system` (Baton itself). |
| `address` | Where the request came from. Empty for the local socket and for what no request did. |
| `action` | What was done (below). |
| `target` | What it was done to: a name, or a run's id. |
| `data` | More about it, a JSON object of at most 4 KB. |
| `prevHash`, `hash` | The chain (below). |

`target` and the other names are cut to 200 characters. Longer `data` has its texts shortened, and if that isn't
enough, only the names of its fields stay.

## What is recorded

| Actions | |
|---|---|
| `session.create`, `token.create` | A sign-in with a password, or a new token. |
| `signin.failed` | A wrong password, or someone who may not sign in. A name that is no user's is left out: it might be a password typed into the wrong field. |
| `session.delete`, `session.revoke`, `token.revoke` | Signing out, and removing a sign-in or token. |
| `user.create`, `user.change`, `user.password`, `user.delete` | Users and roles. A password is only ever "changed". |
| `settings.change`, `group.*`, `profile.*`, `trash.*` | With each changed setting's old and new value; unsetting `proxy` also lists the `proxySecret` and `proxyBypass` it takes. A refused change leaves no entry. |
| `secret.set`, `secret.delete`, `secret.use` | The secret's name, scope and allowed sites. The sign-in to a profile's [proxy](settings.md#a-proxy-for-a-profile) is a `secret.use` by `system`, with the profile and the proxy's address. |
| `licence.set`, `licence.remove` | The licence's id, holder and seats; never the key. |
| `hook.add`, `hook.delete` | Which events; never the command or the address. |
| `channel.add`, `channel.change`, `channel.remove`, `channel.test`, `channel.pause`, `channel.resume` | A [channel](messages.md) by name, with its kind, events, groups and profiles; never an address or password. `channel.pause` by `system` is a channel that failed too often. |
| `automation.add`, `automation.reload`, `automation.delete` | Not Baton reading the files again when it starts. |
| `run.start`, `run.stop`, `run.change` | Never the run's input or state. |
| `run.claim`, `run.release`, `run.resume`, `run.keep`, `run.park` | Takeovers, also when Baton does it (a claim that ran out). Never the reason given when parking: it is free text. |
| `run.page` | Each page command: its kind and what it acted on (below). |
| `browser.open`, `browser.close` | Opening or closing a browser by hand. |
| `live.watch`, `live.leave` | Who watched a profile's browser, from when to when. |
| `live.control`, `live.control_end` | Who had control of the tabs no run owns. Control of a run's tab is its `run.claim` until it is released, resumed or parked. |
| `link.create`, `link.open`, `link.use`, `link.revoke`, `link.end` | A [takeover link](links.md) made, its page looked at, used, revoked, or its session left. The target is the link's id, never its secret. |
| `link.refused` | A link that didn't work; for one that was never made, without a target and at most once a minute per address. |
| `live.download` | A file fetched from the live view: the download's id, not the file's name, which can hold what a run typed. |
| `audit.export`, `audit.cut` | A copy of this log taken, and old entries removed. |

**Never in an entry:** passwords, secret values, tokens, keys, what was typed or pasted, a page command's `value` or
chosen option, the code of `eval`, the text of a page, a run's `input` or `state`. Every stored secret's value is
replaced by `[secret]` in every field, with the limits in [secrets.md](secrets.md). While the stored values can't be
read (a wrong or missing key), entries are still written, without their `target` and `data`.

**A page command's target** is how its holder named the element: a role and name, a label, visible text, a selector or
a ref, each cut to 80 characters. Those are usually words that are on the page. Addresses (`goto`) lose everything
after `?` and `#`, and a name and password in front; what is in the path stays.

**Not recorded:** reading anything (lists, runs, logs, run files, this log), keeping a hold or claim alive, a session
that ran out, sign-ins refused because there were too many wrong ones, how a run ended by itself (that's in its log and
in [events](hooks.md)), what a script does on a website, and anything done to Baton's files on the server machine.

## When an entry can't be written

A change and its entry are one database transaction: if the entry can't be written (a full disk, say), the change
fails. The exceptions, and what happens outside the database:

- **Stopping a run and signing out** always work. So do the last lines of a live view (`live.leave`,
  `live.control*`).
- **Page commands, opening and closing a browser** are recorded *as asked*, before they happen. What can't be recorded
  isn't done; an entry doesn't say it worked.
- **Live views and downloads:** nothing is shown or sent before the entry is written.
- **Secrets:** a script doesn't get a value that can't be recorded. A `fillSecret` is recorded as a page command
  first; its `secret.use` is added after the field was filled.
- **A takeover asked of a running script** is recorded when asked. The line saying it was granted is added after the
  run has already stopped.

## Tamper-evident, and what that means

Each entry's `hash` is SHA-256 over all its fields and the `hash` of the entry before it. `baton audit check` walks
the chain and names the first place where it doesn't fit: an entry changed, removed, or moved.

This shows changes made afterwards. **It does not stop the machine's owner**, or anyone else who can write the
database: they can rewrite the whole chain, so that it fits again. They can also remove the newest entries, or remove
the oldest and add an `audit.cut` entry saying retention did it. To catch that, keep the last hash that `check` prints
somewhere the server can't write, with its entry number, and compare it later:

```sh
baton audit check                                              # note "last hash" and the last entry's number
baton audit export | grep '"hash":"<the hash you noted>"'      # still there: nothing up to it was rewritten
```

(An entry older than `auditDays` is no longer there to compare.)

## How long it is kept

`auditDays` (default 365, at least 30; see [settings.md](settings.md)). Once a day, and at start, older entries are
removed from the oldest end, and one `audit.cut` entry records the last removed entry's number (`through`) and `hash`.
That is what lets `check` accept a log that no longer starts at 1.

## Export

- **JSON lines** (`--format jsonl`, the default): one entry per line, oldest first, with the fields exactly as they
  were hashed. Use this to check a copy.
- **CSV:** the same columns, for spreadsheets. A cell that a spreadsheet would run as a formula (starting with `=`,
  `+`, `-`, `@`, a tab or a line break) gets a `'` in front, so it isn't byte for byte what was hashed.

An export with a filter leaves entries out, so only its single entries can be checked, not the chain.

If entries are removed by age while an export is being made, and it didn't have them yet, the download breaks off
instead of ending with a gap: start it again.

## Checking a copy yourself

An entry's `hash` is the SHA-256, in lower-case hex, of the UTF-8 bytes of one JSON array:

```
["baton.audit.1", id, at, user, via, address, action, target, data, prevHash]
```

- in that order, with no spaces or line breaks between the parts;
- `id` is a number; everything else is a string, except a missing `user`, `address` or `target`, which is `null` (and
  so differs from `""`);
- `data` is the string as stored (itself JSON text), not parsed and written again;
- strings are escaped as `JSON.stringify` does it: `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, other characters below
  U+0020 as `\u00xx` in lower case, and everything else as it is;
- `prevHash` of entry 1 is 64 zeros. Every other entry's is the `hash` of the entry with the `id` one lower.

Because every part is quoted and escaped, two different entries can't give the same bytes. This checks a whole export:

```python
import hashlib, json, sys

FIELDS = ["id", "at", "user", "via", "address", "action", "target", "data", "prevHash"]
previous = None
for line in open(sys.argv[1], encoding="utf-8"):
    e = json.loads(line)
    parts = ["baton.audit.1"] + [e[f] for f in FIELDS]
    text = json.dumps(parts, ensure_ascii=False, separators=(",", ":"))
    assert hashlib.sha256(text.encode("utf-8")).hexdigest() == e["hash"], f"entry {e['id']} was changed"
    if previous:
        assert e["id"] == previous["id"] + 1 and e["prevHash"] == previous["hash"], f"broken before entry {e['id']}"
    previous = e
print("fits; last hash", previous and previous["hash"])
```

(Where the export starts above 1, look for the `audit.cut` entry whose `through` is one below the first `id` and whose
`hash` is the first entry's `prevHash`.)
