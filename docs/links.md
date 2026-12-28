# Takeover links

A link hands one waiting run to whoever opens it: paste it in a chat, and someone takes over in their browser. Making
a link needs a [team licence](licence.md).

## Making one

- In the web UI: **Copy link** on a run that waits for a takeover.
- `baton takeover-link <run>` prints the address. `baton takeover-link list` and `baton takeover-link revoke <id>` are
  for admins, as is **Settings → Links**.

Whoever may take over the run by signing in may make a link for it: admins, developers and operators. Agent tokens
can't. Baton itself makes one for a [channel](messages.md) that puts links in its messages (with `publicUrl` set).

The address is in the answer to whoever made it and nowhere else: Baton keeps only a hash. It starts with `publicUrl`
from `server.json`, or else with the address the server listens on (with `0.0.0.0`, one of the machine's network
addresses). Set `publicUrl` if people open links through a proxy or by name. The part after `#` is the secret, so it
is in no server log and no referrer.

A link can be used until the first of these: `linkMinutes` after it was made (60 by default, at most 24 hours), the
run is over, or its first use. It also stops when it is revoked, when the user who made it is disabled or deleted, or
when the licence ends.

## Using one

The page shows the automation, the profile, why the run waits, whether someone is in control right now (no name), and
one button. Opening the page uses nothing up, so a chat program's preview doesn't spend the link. The button does,
exactly once, and takes control of the run if it still waits: a script that has gone on is never interrupted by it. If
someone else holds the run, they keep it: you take over when they let go. The live view shows while you hold the run.

Opening the same link again in a browser that still has its session offers to go on with that session. Going on in
another tab moves control to that tab; the one before says so and offers to take it back.

The button gives this browser a session **for that run only**, for at most 60 minutes. It is not a sign-in: there is
no list of anything, no other run and no other tab, and a browser that was already signed in stays signed in as it
was. The session ends when the time is up, the run is over, the link is revoked, the licence ends, or you press
**Leave**. An open live view ends with it.

### With a sign-in (the default)

The page asks for a name and password, unless this browser is signed in already; then it says as whom, and offers
another account. The session may do on that run
exactly what an [operator](users.md) may, whatever your role: watch and control the run's tabs, resume (also at a
chosen step), release, keep, park and stop it, read its log, and use the page commands an operator may, `fillSecret`
and `upload` included. The run and the audit log show your name with the link's id.

It also ends when you are disabled or deleted, your password or role changes, or the signed-in browser that pressed
the button is signed out.

### Without a sign-in

With `linksWithoutSignIn` on (off by default; admins only), the button needs no account. **Whoever has the address can
use it.** The session may watch and control the run's tabs, claim it, resume where it stopped, release and park it,
and use the page commands `snapshot`, `screenshot`, `click`, `fill`, `select`, `press` and `goto`. It may not stop or
keep the run, choose a step, ask a running script for control, read the log, fill a stored secret or upload a file
from the server.

So a run that needs a **stored password** typed in needs a link with a sign-in. (The page offers "Sign in instead"
even while the setting is on.)

Switching the setting off ends these sessions at once.

## What holding a link means

Someone holding a run is signed in to the website as its profile: in the run's tabs they can follow links, type
addresses and change whatever that account can change ([users.md](users.md#what-a-role-doesnt-protect-from)). Stored
secrets that a page shows are visible in the live view. The page before the button shows the automation's and
profile's names and the reason to anyone who has the address.

The page removes the secret from the address bar at once, but a browser may still have noted the full address in its
history, and a chat keeps it. Once used, the address is worth nothing.

Making, opening, using, refusing and revoking a link are in the [audit log](audit.md), by the link's id. Wrong links
are limited per address, like wrong passwords ([remote-access.md](remote-access.md#what-baton-does)).
