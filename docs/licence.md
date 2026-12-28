# Licence

Team features need a licence. A licence key is one line of text that your Baton server checks itself, so it works
without internet. Nothing about the licence, or anything else, is sent anywhere.

```sh
baton licence                 # state, holder, seats and dates
baton licence set <key>       # or: baton licence set - < key.txt
baton licence remove
```

A licence turns on the team features of Baton as they arrive: more [users](users.md), reading the
[audit log](audit.md), [takeover links](links.md) and
[messages to Slack, Teams and email](messages.md). Everything Baton does without one keeps working.

The key is kept in `BATON_HOME/licence.key`, readable only by the server's user. Agent tokens can't read, set or remove it.

| State | Meaning |
|---|---|
| `none` | There's no licence. |
| `valid` | Team features are on. |
| `grace` | It has ended; team features stay on for its grace days. |
| `expired` | Team features are off. |
| `invalid` | The key can't be used; `baton licence` says why. |

When a licence ends, team features stop after the grace days. Runs, profiles and data stay: nothing is deleted or changed.

One thing keeps working on purpose: a [profile's proxy](settings.md#a-proxy-for-a-profile) that is already set goes on
being used (stopping would send the browser out directly). It can't be set or changed without a licence, only removed.

A licence dated more than a day after the server's time is `invalid`: check the server's clock.
