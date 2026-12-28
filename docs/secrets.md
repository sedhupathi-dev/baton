# Secrets

Baton stores passwords and other credentials encrypted on the server, each tied to the sites (origins) where it may be used. The API never returns a stored value, runs' output is masked (see [What's masked](#whats-masked)), and agent tokens cannot list, set, or delete secrets.

## Scopes and lookup

Secrets live in one of three scopes:

- **Global** (default): available to every profile.
- **Group** (`--group team`): available to profiles in that group.
- **Profile** (`--profile acct-a`): available only to that profile.

When a secret is looked up for a profile, Baton checks **profile**, then **group**, then **global**. Listing secrets for a group or profile shows both its own secrets and the inherited ones, along with where each comes from.

Lifecycle:

- Deleting a **group** deletes that group's secrets.
- Moving a **profile** to the trash keeps its secrets until the profile is purged; restoring the profile brings its secrets back.
- Purging a trashed profile (individually, emptying the trash, or after the retention period) deletes its secrets.

Baton's own secrets, the webhook addresses and mail passwords of [channels](messages.md), are stored the same way but
belong to no scope above: they aren't listed, looked up, filled or given to anything. They are masked like the others.
They count as encrypted secrets for the key (see below).

## Sites

Each secret has a list of allowed site origins:

- Exact origin: `https://app.example.com` or `https://app.example.com:8443`
- Single-level subdomain wildcard: `https://*.example.com` (matches `https://app.example.com`, does not match `https://example.com` or `https://a.b.example.com`). Do **not** use a wildcard on a shared or public-suffix domain (such as `https://*.github.io` or `https://*.co.uk`): it would also match other people's sites.
- Local/private `http://`: allowed only for `localhost`, `127.0.0.0/8`, `::1`, and private LAN addresses (`10/8`, `172.16/12`, `192.168/16`), with a warning in the response
- Empty list (`[]`): allowed; the secret cannot be filled for an agent and is only usable by automations via `ctx.secret`

Site matching compares parsed origins (scheme, normalized host/punycode, and port), never text prefixes.

## Using secrets

### In a takeover (`fillSecret`)

Whoever holds a run (including an agent token via `baton mcp`, `baton page fill-secret`, or `POST /api/runs/:id/page`) can fill a stored password by name without ever seeing its value:

- `GET /api/runs/:id/secrets` (and `baton page secrets <run>`) lists the names and allowed sites of secrets with non-empty `sites` for that run's profile. `takeover_claim` in MCP adds one line with those names.
- `{ kind: "fillSecret", target, secret }` (alone or in a `batch`) resolves the secret for the run's profile on the server, sends the value to the page process with that one command only, and checks on a single element handle right before typing that:
  - the element's own frame origin (as reported by the browser, not page JS) matches one of the secret's allowed `sites` (`about:blank`, `srcdoc`, `blob:`, and `data:` frames are refused),
  - the target is an editable `<input type="password">`, and
  - the secret has at least one site and is at least 4 characters long (`secrets.set` warns when storing a shorter value).
- **Result masking and anti-readback:** Every page command result (`text`, `title`, `url`, `value`, and errors, including inside batches and Playwright call logs) passes through server-side masking that replaces every secret value applying to the run's profile (from any scope, including overridden values) and its URL-, JSON-, and HTML-escaped forms with `[secret]`. Filled elements are also marked in the document so snapshots always show `[secret]` as their value (even after clicking "show password" or across a new claim).
- **No reading in pieces:** on a profile with any stored secret (its own, its group's or a global one), an agent token is also limited on every page of the run, so it can't work a value out part by part:
  - elements are picked by `ref`, or by role, label or text with the full name (as if `exact` was set); CSS selectors are refused, because `input[value^="h"]` would confirm a guess,
  - in a text field `press` only takes keys that don't change, select or copy text (`Enter`, `Tab`, `Shift+Tab`, `Escape`, arrows, `Home`, `End`, `PageUp`, `PageDown`; no `Enter` in a field with several lines, and no `Tab` in a text editor). `fill` replaces a field's whole text as usual,
  - errors leave out the pieces of the page that Playwright quotes.
- **What masking can't do:** a mask confirms a guess. Someone who can write text into a page and read it back sees which of it turns into `[secret]`, so an agent can find out a short PIN or a common password by trying. Use long random passwords.
- Each use emits a `secret.used` event (`name`, `scope`, `run`, `by`)—never the value.

### In automations (`ctx.secret`)

Steps and takeover actions can call `await ctx.secret("name")` to read any secret for the run's profile (including secrets with empty `sites`). Missing secrets or key problems throw a clear error naming the secret.

**A script can do anything with `ctx.secret`.** Baton masks what a run leaves behind (below), but don't log, return, or save the value on purpose.

## What's masked

For a secret that a [`proxySecret`](settings.md#a-proxy-for-a-profile) names, the password after `name:` is masked on its own too.

A stored value is replaced with `[secret]`, also when it's URL-, JSON-, HTML- or base64-encoded (so a `Basic` sign-in header too), line by line for a value with several lines, without the spaces around it, and with repeated spaces as one. Values and lines that are very short (under 4 characters; under 8 for a line or an encoded part) are not.

**HTML** means what browsers, libraries and templates write, on its own or inside a JSON string: `&` as `&amp;`; `<` and `>` both escaped or both left; `"` left as it is, or `&quot;`, `&#34;` or `&#x22;`; `'` left, or `&#39;`, `&#039;`, `&#x27;` or `&apos;`. A space in a value also matches a no-break space, written as such or as `&nbsp;`. A single line of a longer value, and its form with repeated spaces as one, get the usual spellings only (not `&#34;`, `&#x22;` or `&#039;`).

| Where | What |
| --- | --- |
| Before it's stored or sent on | A run's log (also what its process prints), console, `failure.json`, page text (`.aria.txt`), status, step names, reason, error and result; so events and hook payloads too. Reasons given when parking. All values of the profile's levels, and those the run was given, even if changed or deleted since. Playwright quotes pieces of the page in its errors and cuts long ones off, maybe in the middle of a value: when there's something to mask, those quotes are left out (`<…>`) and whole ones stay. |
| When it's shown | A run's `state`. It's stored as the script left it, so the script gets it back unchanged. |
| Everything an agent token gets | Cleaned once more with every value in the store, errors included. Once there's any secret, the pieces of a page that Playwright quotes are left out of reasons and messages. |

If the key can't be read, runs go on (masking the values they were given) and agent tokens get an error instead of answers.

**Limits:**

- **Pictures** have limits of their own, [below](#pictures).
- **A value can be shown in a way Baton doesn't recognise:** cut in pieces, reformatted, or otherwise encoded, also encoded twice in ways not named above (HTML of HTML, base64 of JSON), or with letters written as HTML references (`&uuml;`, `&#252;`).
- **Files a script writes itself** aren't touched, and neither are the names it gives them: `ctx.screenshot` with an encoded value (base64, say) as the name keeps that name on disk and in the run's list of files (agent tokens get it masked).
- **`hooks.log`** holds whatever a hook prints.
- **A run's `input`** is stored as given, except what the automation marks with `sensitive()` (below).
- **A run's `state`** is stored as the script left it (above), so a value kept there is readable in the database and its backups.
- **The browser's own data** (the profile's folder: cookies, history, site storage, downloads) keeps whatever the pages were given. Baton doesn't clean or encrypt it.
- **A mask confirms a guess:** someone who can write text and read it back sees which of it turns into `[secret]`, so a short PIN or a common password isn't safe from an agent.

## Sensitive inputs

A run's input can hold a password or a one-time code. What the automation marks with
[`sensitive()`](automations.md#sensitive-input-sensitive) is encrypted with the same key before the run is stored, bound
to that run and field. If there's no key yet, it's made then; if the key can't be read, the run isn't started.

- **Nobody gets it back:** the API, the web UI, the CLI and MCP show `[sensitive]`; agent tokens see no input at all.
- **Only the run has it:** the script and takeover actions, while the server keeps it out of the run's log, console,
  status, errors, result, text files and page command answers (`[secret]`, as above), and covers it in
  [pictures](#pictures). Other runs don't know it, so it isn't masked there.
- **A value under 4 characters** is hidden in the input but **can't be masked** in the log or anywhere else.
- **Not protected:** what the script copies into `state` is stored as it is (only shown masked); the live view shows what the page
  shows, and pictures have [their limits](#pictures); the names of fields (the keys of a `z.record` too) aren't encrypted; what you
  typed on a command line stays in your shell's history.
- **Without the key** a run with a sensitive input fails, naming the key problem, and its `state` isn't shown.

## Pictures

Screenshots (a step's `screenshot()`, screens, a failure, the end of a run, the `screenshot` page command) are covered
with magenta boxes before they're taken:

- every password field, and every field `fillSecret` filled, whatever type it has now;
- every field or element that shows a value the run was given (`ctx.secret`, `fillSecret`, [sensitive inputs](#sensitive-inputs)), also in iframes and open shadow roots;
- what `redactSelectors` names (a [setting](settings.md): a list of CSS selectors; global, group and profile add up).

If covering fails or takes more than a few seconds (a wrong selector, a page that hangs, something new that appears
meanwhile), there's **no picture** and the run's log says why. The run goes on; the page command answers with an error.
A frame that can't be looked into is covered whole.

An agent token or an [operator](users.md) can take a picture of a run they control (`screenshot`, saved as `agent-<time>.png`) and download only
those files, with its claim (`X-Baton-Claim` header or `?claim=`). Such a picture covers **every** value of the profile,
not only the ones the run was given.

The values themselves never go into the page, which could be a site they don't belong to: the page's text is searched in
Baton's own process. Whoever controls a run can also download the pictures an earlier holder took of it.

**Not covered**, so don't rely on pictures to hide these:

- anything on a page that works against it: its scripts can undo the covering, or notice which of its elements get covered
  (so a guessed value is confirmed, as with [masks](#whats-masked));
- text drawn on a canvas, inside pictures, PDFs and videos, or by CSS (`::before`, `::after`, `content`, backgrounds);
- closed shadow roots (name the element around them in `redactSelectors`);
- a value cut in pieces over separate elements that don't share a small element, reformatted, or otherwise encoded;
- values of under 4 characters;
- the live view: a person or a web session watching sees the page as it is;
- after a server restart, values an earlier part of the run was given (marked and password fields are still covered);
- pictures taken by an automation's own Playwright calls (`page.screenshot`), by `eval` and by actions.

## CLI usage

Values are never accepted as command-line arguments (which would expose them in shell history and process lists). Enter them at the hidden prompt or pipe them on stdin with `--stdin`:

```bash
# Global secret (prompts without echoing)
baton secret set login-password --site https://app.example.com

# Profile secret from stdin
printf '%s' "$MY_SECRET" | baton secret set login-password --profile acct-a --site https://app.example.com --stdin

# Update only the allowed sites of an existing secret
baton secret set login-password --profile acct-a --site https://*.example.com --sites-only

# List secrets visible to a profile (own and inherited)
baton secret list --profile acct-a

# Delete a secret from a specific scope
baton secret delete login-password --profile acct-a
```

## Web UI

Open **Settings → Secrets** (`#secrets`) for global secrets, or the Secrets section on a group's or profile's page for scoped secrets and overrides. Values are typed into a dialog and never shown again; editing with the value blank changes only the allowed sites. Inherited secrets show where they come from and can be overridden; deleting removes only the secret in that scope.

## Checked by

`tests/e2e/leaks.test.ts` sends known values through a run and an agent's takeover (API, `baton mcp` and `/api/mcp`), then searches for them in what the agent got, the run folders, the database, the audit log (table, list and both exports), what hooks and webhooks got and what the server printed, checks pictures by colour, and listens in from another site's page. A new route or page command fails it until it's named there. It also searches what Slack, Teams and the mail server got.

## Encryption key

Secrets are encrypted with AES-256-GCM using a 32-byte key:

1. If `BATON_SECRET_KEY` is set in the server's environment (32 bytes, base64-encoded), Baton uses it and does not read or write a key file.
2. Otherwise, Baton uses `BATON_HOME/secret.key`, created atomically with permissions `0600` when the first secret is stored.

Safety rules:

- Baton never overwrites an existing key file and never creates a new key while encrypted secrets already exist in the database.
- Encrypted run inputs don't count for that: with no stored secrets and no key file, the next sensitive input makes a new key, and inputs encrypted with the old key can't be opened any more.
- If the key is missing, has the wrong length, has permissions wider than `0600`, or does not match the stored secrets' key id, the server still starts and returns a clear error when secrets are used.

## What this protects (and what it does not)

- **Protected:** The stored secrets and sensitive inputs in a copied `baton.db`, its `-wal` file, or a database backup (`baton.db.bak-*`) can't be read without the key (the rest of the database, such as a run's `state` and plain `input`, can). Secret values are masked in logs, events and agent answers as described under [What's masked](#whats-masked).
- **Not protected:** Copying the entire `BATON_HOME` folder gives an attacker both `baton.db` and `secret.key` when the key is stored on disk inside `BATON_HOME`.
- **Not protected:** Any process running as the same OS user as the Baton server can read both `baton.db` and `secret.key` (or the server's environment).
- **Back up the key separately:** Database backups never contain the key. Keep a separate, secure backup of `secret.key` (or `BATON_SECRET_KEY`)—if the key is lost, stored secrets cannot be recovered.

## If the key is lost

Baton refuses to create a new key while encrypted secrets still exist in the database. To start over after losing the key:

1. Delete all stored secrets across global, group, and profile scopes (`baton secret delete …`), and remove every
   channel (`baton channel remove …`).
2. Purge any trashed profiles that still had secrets (`baton trash delete <id>` or `baton trash empty`), because trashed profiles retain their secrets until purged.
3. Store your next secret (`baton secret set …`): with no encrypted secrets left in the database, Baton creates a new `secret.key` automatically.
