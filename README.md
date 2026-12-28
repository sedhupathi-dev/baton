# Baton

**Early version · Linux only · source-available: free for personal use, paid for organisations' production use
([licence](#licence)).**

Self-hosted handover server for Playwright automations. Scripts run the routine work as named steps in real browsers,
one profile (a browser with its own cookies and sign-ins) per account. When something unexpected happens (a sign-in, a
popup, a changed form), the run stops on that screen. A person takes control live in the web UI, or an AI agent steps
in through MCP, the CLI or the HTTP API, fixes the page, and hands control back to the script.

![A person in control of a stopped run, signing in to the test site through the live view](docs/images/takeover.png)

Say a nightly script adds entries to a web dashboard that has no API, and one night the site has signed it out. A plain
Playwright script fails and its browser closes, so you find out later and start again. Baton keeps the tab open, lets
you sign in from a browser, and carries on from the step that stopped, without repeating the finished ones.

## How a handover works

1. A script runs its steps in a profile, in real Chrome or Chromium.
2. When a step throws, calls `handover(reason)` (the script asking for help), or hits a screen it was told to hand
   over, the run pauses on that tab with status **needs takeover** and saves a screenshot and the page as text.
3. One controller at a time takes over: a person in the web UI, or an agent over [MCP](docs/mcp.md) or the
   [CLI](docs/agents.md).
4. The run resumes in the same tab, at the step you choose. A handover can carry an `until` check (the script's test
   for "is it solved?"), and then the run resumes by itself.

## Requirements

- Linux.
- Node.js 24 or newer.
- For a checkout, pnpm 12: `npm install -g pnpm@12` (the exact version is pinned in `package.json`).
- Google Chrome or Chromium, plus normal desktop fonts.
- Xvfb for the default virtual display (not needed with `displayMode` set to `window` or `headless`).

On Ubuntu or Debian: `sudo apt install xvfb fonts-noto-core fonts-noto-color-emoji`.

## Install

**From a git checkout:**

```sh
git clone https://github.com/sedhupathi-dev/baton && cd baton
pnpm install && pnpm build
alias baton="node $PWD/packages/baton/src/bin.ts"
```

**With Nix** (x86_64 Linux; brings its own Node and Xvfb, you provide Chrome or Chromium):

```sh
nix profile add github:sedhupathi-dev/baton
```

On NixOS, use the flake's service module: [server setup](docs/server-setup.md#install-on-nixos-the-flake).

**In a container** (Docker or Podman, from a checkout; Chromium is included):

```sh
mkdir -p docker/automations                                        # your automation files go here
docker compose -f docker/compose.yaml up -d --build                # or podman-compose
docker compose -f docker/compose.yaml exec baton baton init        # set the admin password
```

The port is published on `127.0.0.1` only; keep it that way. See
[running in a container](docs/server-setup.md#run-in-a-container-docker-or-podman).

## Quick start

From a checkout, with the `baton` alias above. `baton serve` stays in the foreground.

```sh
baton init      # listen address, port (4700) and admin password
baton serve
```

In a second terminal, in the same folder (set the alias there too), create a profile, start the built-in test site and
run the [example automation](examples/upload-listing/upload-listing.ts) on it:

```sh
baton group create team
baton profile create acct-a --group team
pnpm fixture &                                          # test site on http://127.0.0.1:4600
baton automation add examples/upload-listing/upload-listing.ts
echo '{ "site": "http://127.0.0.1:4600", "listings": [{ "title": "Brass lamp", "price": 450, "category": "Home > Decor" }] }' > listings.json
baton run upload-listing --profile acct-a --input @listings.json --wait
```

The profile isn't signed in to the test site, so the command exits with code `4` (needs takeover). Take over:

1. Open `http://127.0.0.1:4700` and sign in with your admin password.
2. Open the run under **Runs** and click **Take control**.
3. In the live browser, sign in to the test site as `demo` / `demo123`.

The run notices the sign-in and resumes by itself after a few seconds. `baton runs show <run-id>` then shows status
`done`. [Getting started](docs/getting-started.md) explains each step.

## Writing an automation

An automation is a TypeScript or JavaScript file that default-exports `defineAutomation(…)`. Each step returns the
name of the next step, or `"done"`.

```ts
import { defineAutomation, seconds } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "add-entry",
  describe: "Add entries, one per title",
  sites: ["app.example.com"],
  input: z.object({ titles: z.array(z.string().min(1)) }),
  state: z.object({ added: z.array(z.string()).default([]) }),
  items: (input) => input.titles, // the steps run once per title
  start: "open",
  steps: {
    open: async ({ page, handover }) => {
      page.setDefaultTimeout(seconds(10));
      await page.goto("https://app.example.com/entries/new");
      if (page.url().includes("/login"))
        return handover("Signed out: sign in", { until: async (page) => !page.url().includes("/login") });
      return "save";
    },
    save: {
      describe: "Fill in the form and save",
      once: true, // cut off in here? Baton asks for a takeover instead of saving twice
      run: async ({ page, item, state }) => {
        await page.getByLabel("Title").fill(item);
        await page.getByRole("button", { name: "Save" }).click();
        await page.getByRole("status").waitFor();
        state.added.push(item);
        return "done";
      },
    },
  },
  result: (state) => ({ added: state.added }),
});
```

Keep it in an [automations folder](docs/automations.md#an-automations-folder), where `baton link` makes
`@thirailabs/baton` importable, then run `baton automation add <file>`. See
[writing automations](docs/automations.md).

## Connect an agent

Baton has no built-in AI: you connect your own agent. Give it a limited token:

```sh
baton token create my-agent --agent      # shown once
```

**MCP.** Each automation appears as a tool (`run_<name>`), next to takeover tools. For an agent on the same machine:

```json
{
  "mcpServers": {
    "baton": {
      "command": "baton",
      "args": ["mcp"],
      "env": { "BATON_TOKEN": "bt_..." }
    }
  }
}
```

From a checkout, use `"command": "node"` and `"args": ["/path/to/baton/packages/baton/src/bin.ts", "mcp"]`. For an
agent on another machine, see [MCP over SSH or the network](docs/mcp.md).

**CLI.** Point the agent at [docs/agents.md](docs/agents.md). A takeover looks like this. It's an example to adapt: use
your run's id and click what is on its page. Agents don't type passwords, so a sign-in like the quick start's is for a
person.

```sh
export BATON_TOKEN=bt_...
baton runs show <run>
export BATON_CLAIM=$(baton takeover claim <run> --as my-agent)
baton page snapshot <run> --usable
baton page click <run> --role button --name "Maybe later"
baton resume <run>
```

A [hook](docs/hooks.md) on `run.needs_takeover` can start the agent for you.

An automation also costs an agent far fewer tokens than clicking through the pages itself: see the
[benchmark](docs/benchmark.md).

## Common commands

| Command | Does |
|---|---|
| `baton status` | Version, browsers in use, runs under way, disk use |
| `baton run <automation> --profile <name> --input @file.json [--wait]` | Queue a run |
| `baton runs list` / `show <run>` / `log <run> --follow` / `stop <run>` | Watch and manage runs |
| `baton takeover claim <run>` | Take control (prints a claim id) |
| `baton page snapshot <run>` | The run's page as text, while you hold it |
| `baton resume <run> [--from <step>]` | Hand back to the script |
| `baton park <run>` | Give up for now and free the browser |
| `baton profile open <name>` | Open a profile's browser, for example to sign in |
| `baton secret set <name> --site <origin>` | Store an encrypted password (prompts for it) |
| `baton events --follow` | What is happening |

Add `--json` for machine-readable output. All commands: [CLI reference](docs/cli.md).

## Settings

Change settings in the web UI or with `baton config set <key>=<value>` (for example `maxBrowsers`, how many browsers
may be open at once); many can also be set per group or profile. Every setting: [settings](docs/settings.md). The listen
address and port are set by `baton init`. Reaching Baton from another computer: [remote access](docs/remote-access.md).

## Secrets and teams

- Passwords can be stored encrypted, tied to allowed site origins, and filled in without showing them to an agent.
  Logs, snapshots, results and screenshots are masked: [secrets](docs/secrets.md).
- Team features need a [licence key](docs/licence.md), checked offline: [more than one user and roles](docs/users.md),
  [takeover links](docs/links.md), [Slack, Teams and email messages](docs/messages.md),
  [reading the audit log](docs/audit.md) and [setting a per-profile proxy](docs/settings.md#a-proxy-for-a-profile).
  To get a key, [email the licensor](COMMERCIAL-LICENSE.md).

## Data and updates

Everything is in `BATON_HOME` (default `~/.baton`, readable only by you): the database, browser profiles with their
sign-ins, run files and `secret.key`.

To update, check `baton status` shows nothing running, then:

- **Checkout:** `git pull && pnpm install && pnpm build`, then restart `baton serve`.
- **Nix:** `nix profile upgrade baton`; on NixOS, `nix flake update baton` and `nixos-rebuild switch`. Restart the
  server.
- **Container:** `git pull`, then `docker compose -f docker/compose.yaml up -d --build`.

When an update changes the database, Baton first makes a checked copy of it. That copy doesn't include `secret.key`
or other files, so back those up yourself. An older version refuses a newer database:
[upgrading and going back](docs/server-setup.md#upgrading-and-going-back). Before upgrading, read the
[changelog](CHANGELOG.md).

## Limits

- **Linux only** for now.
- **No getting around bot detection.** Baton drives a normal installed browser and does not try to bypass anti-bot
  checks or CAPTCHAs.
- **Same-user isolation:** an agent running as the same OS user on the same machine can read Baton's files and local
  socket. Real separation needs an agent token used from another machine or a separate user.
- **Masking has limits.** A site can show a value in a way Baton doesn't recognise (split across elements, inside an
  image), the live view isn't masked, and masking can confirm guesses of short or common passwords.
- **Roles limit Baton**, not what someone can do on a website a profile is signed in to; developers can run code as
  the server user ([details](docs/users.md#what-a-role-doesnt-protect-from)).
- **No second factor** on Baton's sign-in. Don't expose it to the internet without
  [the precautions here](docs/remote-access.md).
- **Less tested:** phone takeover (emulated phone only), Slack and Teams delivery (against a stand-in), and the
  container under Docker (tested with rootless Podman on Ubuntu 24.04).

## Licence

Source-available under the [Business Source License 1.1](LICENSE): free for personal use, trying it out and
development; production use in an organisation needs a [commercial licence](COMMERCIAL-LICENSE.md). Each version
becomes open source (Apache 2.0) two years after its release.

## Contributing

Bug reports are welcome: open an issue. Code from outside isn't accepted yet, so please don't send pull requests.

## Development

```sh
pnpm install
pnpm verify         # typecheck, lint, build, secret scan and all tests
pnpm dev            # server restarting on changes, plus the web UI with live reload (data in .baton/)
pnpm fixture        # test site on http://127.0.0.1:4600 (demo / demo123)
pnpm smoke          # can this machine run Baton's browsers? (BATON_CHROME=/path/to/chrome)
pnpm bench:agent    # the agent token benchmark
pnpm release:test   # build the Nix package and test it as installed (needs Nix)
```

`pnpm verify` needs Chrome, Xvfb and a git checkout. Its secret scan uses [gitleaks](https://github.com/gitleaks/gitleaks)
and is left out when that isn't installed.

Rules for working in the code: [AGENTS.md](AGENTS.md). More docs: [docs/](docs/README.md), [architecture](docs/design.md),
[HTTP API](docs/api.md), [releasing](docs/releasing.md).
