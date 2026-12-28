# Users and roles

A new server has one user, `admin`, whose password `baton init` sets. More users need a team licence.

| | admin | developer | operator |
|---|---|---|---|
| Users, licence, global settings, hooks, trash | yes | no | no |
| Tokens and signed-in browsers | everyone's | own | own browsers only; can't create tokens |
| Groups, profiles, automations, events, schedules, run files | yes | yes | no |
| Secrets | set, list, delete | set, list | no |
| `eval`, actions, screenshots | yes | yes | no |
| Live view | yes | yes | only the tabs of a run they hold |
| Manual runs, opening a browser | yes | yes | no |
| Names to start a run with: list profiles, list and read automations (as agent tokens see them) | yes | yes | yes |
| Start a run (operators: without `hooks` and `noDefaultHooks`) | yes | yes | yes |
| See runs and their logs; claim, resume, keep, park and stop; the page commands an agent token may use | yes | yes | yes |
| Make a [takeover link](links.md) for a waiting run | yes | yes | yes |
| List and revoke takeover links | yes | no | no |

Operators see runs as [agent tokens](agents.md#agent-tokens) do: without `input`, `state` and saved errors, and with
stored secret values left out of everything else they are sent, log lines and error messages included (within the
limits in [secrets.md](secrets.md)). While the stored values can't be read, operators get no answers, as agent tokens
don't; they can still sign in and out. They
may list profiles and automations, so they can start a run, and get what agent tokens get: everything about them but
an automation's hooks, which includes the path of its file on the server.

Passwords are not stored, only a salted hash of each.

## The live view for operators

An operator sees a profile's browser only while they hold a run of it that waits for a takeover: they take control of
the run first (their own claim; a claim id from someone else is refused). It ends within a few seconds when they
release, resume, park or stop the run, their claim runs out, someone else takes over, or their user is disabled or
given another role. What they see and can do:

- **Tabs:** the run's own tab, and tabs opened from it (links that open a new tab, pop-ups), and from those. No
  others: not tabs that were open besides, not tabs a script or another viewer opens. A tab opened by Ctrl-, Shift- or
  middle-clicking a link doesn't count either, as the browser doesn't say where it came from.
- **Another tab in front** (the session is shared with everyone watching): they're told so and shown an empty picture,
  with nothing of that tab. Choosing one of theirs brings it to the front for everybody.
- **In their tabs:** click, type, scroll, paste, copy selected text, answer dialogs, pick files from their own computer,
  go back, forward and reload, and go to `http` and `https` addresses. They can close the tabs opened from the run's,
  not the run's own.
- **Not:** open a new tab, take control of other tabs, or use the keys that open the browser's own pages and tools.
  Nor paste from the clipboard of the machine the browser runs on, which may hold what someone copied in another tab:
  the middle mouse button isn't available to them, nor the keys that paste there. Text from their own clipboard is
  still pasted. One limit remains: a web page that the profile has already allowed to read the clipboard still can. A
  tab that shows a file, a browser page (`chrome:`), developer tools or a page's source counts as not theirs until
  it's on the web again.
- **Downloads:** only those that started in their tabs while they were watching them, and only while they still hold
  that run.
- **Secrets on the page:** the picture and copied text are the page as it is. Stored secrets on it are **not** shown
  as `[secret]` here, unlike in runs and logs.

## What a role doesn't protect from

- **Developers.** An automation is code that runs as the server's user, so a developer who adds one can do what the
  server can, including reading its database and files. The developer role keeps order; it is not protection from
  developers.
- **The machine's owner.** The local socket without a token has admin rights: whoever can open it owns the server.
  So does anyone who can read or write `BATON_HOME`.
- **The website.** Roles limit Baton, not what someone can do in a signed-in page they were given control of. An
  operator holding a run is signed in there as the profile: they can follow links, type addresses, and change
  whatever that account can change, on that site and on any other the profile is signed in to.

## Managing users

On the server machine, or with an admin's token:

```sh
baton user add olive operator     # asks for the password, or reads it from standard input
baton user list
baton user role olive developer   # signs their browsers out
baton user disable olive          # their tokens and browsers stop at once
baton user enable olive
baton user password olive         # your own asks for the current password first
baton user delete olive           # deletes their tokens too; runs keep the name
```

Passwords are never given as arguments. Names are 1–63 letters, digits, dots, dashes and underscores; upper and
lower case don't tell two users apart.

- There is always an enabled admin: the last one can't be deleted, disabled or given a lesser role.
- A new role or password, set by an admin, signs that user's browsers out. It does **not** end their API tokens (from
  `baton login` or `baton token create`): revoke those with `baton token revoke <id>`. Changing your own password signs
  out your other browsers, and leaves tokens alone too.
- Disabling a user stops everything of theirs at once: browsers, tokens and open live views. Deleting does too.
- Without a team licence, nobody can be made an admin or be enabled again while another user is enabled: only admins
  get in then, so that would be a way around it.
- A licence allows a number of enabled users; disabled ones don't count.
- When a licence ends, nobody is deleted. After its grace days only admins can sign in, and other users' tokens stop
  working, until there is a licence again.
- If nobody can sign in any more, run `baton init` on the server machine: it sets the password of `admin`, and makes
  that user an enabled admin (creating it if it was deleted).

## In the web UI

- **Settings → Users** (admins): add users, change a role, set a new password, disable, enable and delete, and enter
  or remove the licence. A password made there ("Make one") is shown once.
- Each role is shown only what it may use; a page that isn't for someone says so.
- At the foot of the sidebar: who you are, with **Change password** and **Sign out**.
- While a licence is in its grace days, admins are told on every page; the note can be closed for a day.
- "Last sign-in" comes from the event log, and says "Not known" when the newest 1000 events have none.

## Signing in

While `admin` is the only user, the password is enough. With more users, the web UI asks for your name as well, and
so does `baton login` (or pass `--user <name>`).

Signed-in browsers are signed out after a while, and wrong passwords are limited: see
[remote-access.md](remote-access.md#what-baton-does).

## Tokens

A token a user creates acts with that user's role, or as an agent token if it is one (`--agent`); it can never do
more than either. It stops when its user is disabled or deleted. Tokens made on the server machine without a token
of their own (`baton token create` there) belong to no user: a full one has admin rights.

Claims and events name the user: `olive` from a signed-in browser, `olive (laptop)` from the token named `laptop`.
A token without a user names itself (`--as`).
