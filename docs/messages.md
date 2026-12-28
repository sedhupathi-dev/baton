# Messages to Slack, Teams and email

Baton can send a short message when a run needs someone, or ends: to a Slack channel, a Teams channel or by email.
Each such place is a **channel**. Only admins set them up, and they need a team [licence](licence.md).

For anything else (an agent, a chat tool not listed, your own program), use [hooks](hooks.md). They are not changed by
this and need no licence.

## What leaves the machine

A message holds only this:

- the automation's name and what happened (needs a takeover, failed, was parked, is done);
- the profile's name;
- the run's **reason** (not for `done`): every stored secret masked, at most 300 characters, on one line;
- if `publicUrl` is set in `server.json`: the run's address, or a takeover link if the channel asks for one.

Never a page's text, a run's input, state or result, its log, or a picture. What Playwright quotes from a page in an
error is left out of the reason. While the stored secrets can't be read (a wrong or missing key), messages go without a
reason.

**The reason is free text**: it's what the script said, or an error's words. Baton masks the values it stores; it can't
know what else is private in them. If an automation puts a customer's name in a reason, the message carries it.

It goes to whoever runs the service: Slack, Microsoft, or your mail server and the recipients' servers.

A test message (**Send test**, `baton channel test`) holds only the channel's name.

## Setting one up

In the web UI: **Settings → Channels → Add channel**. Or on the command line, which asks for the address or password
(or reads it from standard input with `--stdin`; neither is ever an argument):

```sh
baton channel add team-alerts --kind slack
baton channel add ops --kind teams --on needs_takeover,failed --group team
baton channel add mail --kind email --host mail.example.com --user baton --from baton@example.com --to team@example.com
baton channel test team-alerts
baton channel list
baton channel pause team-alerts        # and: resume, remove
```

**Events:** `needs_takeover`, `failed`, `parked`, `done`. Without `--on`: the first three.

**Which runs:** all of them, unless the channel names groups or profiles (`--group`, `--profile`, each can be
repeated); then those of a named profile or of a profile in a named group. A group or profile that is deleted drops
out; a new one with the same name isn't taken for it. A run started without the global hooks (`--no-default-hooks`,
and every manual run) sends nothing.

### Slack

Create an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) for the
channel. Baton takes `https://hooks.slack.com/services/…` and `https://hooks.slack-gov.com/services/…`, nothing else.
The reason is sent as plain `rich_text`, which Slack doesn't read as mentions, links or formatting.

### Teams

In Teams, make a workflow with the Workflows app ("post to a channel when a webhook request is received") and copy the
address it shows. Baton takes `https://….environment.api.powerplatform.com/…`, and sends a message with an Adaptive
Card. Older addresses (`….logic.azure.com`, `….webhook.office.com`) stopped working and are refused.

**Not tried against the real service:** the Slack and Teams messages follow their documentation and are tested against
a stand-in. Send a test message after setting a channel up.

### Email

SMTP with TLS, always: `--security starttls` (port 587 by default; the server must offer STARTTLS) or
`--security tls` (port 465). The server's certificate is checked, and there is no way to switch that off or to fall
back to a plain connection. Signing in uses `AUTH PLAIN` or `LOGIN`. The mail is plain text. The mail server can be on
your own network.

Changing the server, port, security or user asks for the password again, so a stored password is only ever sent where
it was given for.

## Takeover links in a message

Off unless you switch it on for a channel (`--takeover-link`). A message about a run that needs a takeover then carries
a [takeover link](links.md) instead of the run's address. **Whoever can read the channel can use it**, once, within
`linkMinutes`; with `linksWithoutSignIn` on, without an account.

It needs `publicUrl` in `server.json`. Without it no takeover link is made and the message has no address.

Each message gets its own link, made by Baton itself (in the audit log as `link.create` by `system`, and listed under
Settings → Links as made by `channel <name>`). Its address goes into that message and nowhere else. A second try of the
same message carries the same link; after a server restart it gets a new one, and the earlier one is revoked.

A message that is given up on (the channel is paused, removed, changed so that it no longer fits, or every try failed)
takes its unused link with it: the link is revoked. Links in messages that were delivered stay as they are, also when
the channel is removed: revoke them in Settings → Links. One exception, on the safe side: a message that is **being
sent** as its channel is paused, removed or changed may still arrive, and its link is revoked all the same.

A later try carries the same link only while it still works; one that has ended is replaced. A link you revoke in
Settings → Links is not replaced: the next try carries the run's address.

## Delivery

- At most one message per channel for the same run, event and reason in 5 minutes.
- Three tries, each with a time limit of 20 seconds. Redirects aren't followed.
- After a failed try the **whole channel waits** (15 seconds, after a second try 60) before anything more is sent to it,
  so a short outage costs one failure and not one for every message. A `429` answer that says how long to wait
  (`Retry-After`, in seconds) is followed, up to 5 minutes. The wait also holds over a restart.
- Before every try Baton looks again at who the channel is for, the run's profile included. A message the channel no
  longer asks for isn't sent. A new webhook address or new mail settings drop what waits.
- A channel that fails 10 tries in a row is **paused**, which the web UI and `baton channel list` show, and what waited
  for it is dropped. Resume it when it's fixed.
- One message at a time per channel. A slow or dead service holds up no run, no other channel, and not the server's
  closing.
- Messages still waiting when the server stops are sent after it starts again, unless they are over an hour old. One
  that was on its way as the server stopped may arrive twice.

A failure is shown in Baton's own words (`Slack answered 404`, `couldn't reach the mail server (ECONNREFUSED)`), never
with the address or the server's text.

## Addresses and passwords

A webhook address is a password: whoever has it can post to your channel. Baton keeps it, and the mail password,
encrypted like a [secret](secrets.md) but apart from your secrets: they are not listed with them, and no script,
`fillSecret`, proxy or answer of the API can reach them. They are masked wherever stored values are masked, and so are
the parts of an address (its path, its `sig`). The web UI shows only a webhook's host.

Setting up, changing, testing, pausing, resuming and removing a channel are in the [audit log](audit.md), without
addresses or passwords.
