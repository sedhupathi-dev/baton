# Getting started

## What you need

- Linux and Node.js 24 or newer.
- Google Chrome or Chromium, plus normal desktop fonts (`fonts-noto-core`, `fonts-noto-color-emoji` on Debian/Ubuntu).
- Xvfb (`apt install xvfb`, or your distribution's package) for the default virtual-display mode (`displayMode=auto`).
  You can also switch to `window` (normal browser windows on an X11 or Wayland desktop) or `headless` (no Xvfb or
  desktop needed); see [server-setup.md](server-setup.md).

In a checkout, `pnpm smoke` checks that this machine can run Baton's browsers.

## Install

To run Baton in Docker or Podman instead of installing on the host, see
[Run in a container](server-setup.md#run-in-a-container-docker-or-podman).

### From a checkout

```sh
git clone https://github.com/sedhupathi-dev/baton && cd baton
pnpm install && pnpm build          # pnpm build makes the web UI the server serves
alias baton="node $PWD/packages/baton/src/bin.ts"
```

### With a packed npm release (`.tgz`)

Build and pack the release from a checkout (`pnpm release:build` writes into `release/`):

```sh
pnpm release:build && (cd release && npm pack)
npm install -g ./release/thirailabs-baton-<version>.tgz
```

### With Nix

Baton is a Nix flake (on NixOS, use its module: [server-setup.md](server-setup.md#install-on-nixos-the-flake)):

```sh
nix profile add github:sedhupathi-dev/baton          # a release tag: github:sedhupathi-dev/baton/vX.Y.Z
```

## Start the server

```sh
baton init     # where to listen (127.0.0.1, or 0.0.0.0 for your LAN), the port (4700), the admin password
baton serve    # runs in the foreground; see server-setup.md to run it as a service
```

Leave `baton serve` running and open a second terminal for the commands below (if you used the checkout `alias baton=…`,
set it in the second terminal too). Check that the server is answering:

```sh
baton status
```

On a Linux desktop, `baton serve` opens the web UI in your browser once it is listening. Pass `--no-open` (or set
`BATON_OPEN=0`) to skip opening it, or `--open` to open it even outside an interactive terminal.

Everything Baton keeps (database, browser profiles, run files) is in `~/.baton` (`BATON_HOME` to change it),
readable only by you. To use a non-default port with `baton init`, pass `--port <port>` (or enter it at the prompt).

- **The web UI:** open `http://<host>:<port>` (default `http://127.0.0.1:4700`) and sign in with the admin password.
  Baton only answers this machine and private LAN addresses; for anywhere else see [remote-access.md](remote-access.md).
- **The CLI on the same machine** needs no sign-in: it talks to the server through a socket file in `BATON_HOME`
  (`~/.baton/baton.sock`) that only your user can open. From another machine, use ssh: `ssh <host> baton runs list`.

## Make a profile

A **profile** is one browser with its own cookies and logins (usually one account). Profiles live in **groups**,
which share settings.

```sh
baton group create team
baton profile create acct-a --group team
```

If you want to sign in to a site ahead of time, open the web UI → Profiles → `acct-a` → **Open browser**, click into
the live view and sign in as usual (one-time codes included), then close it: the sign-in stays in the profile. To see
a takeover happen on the first run below, leave `acct-a` signed out.

## Run the example automation

The repo has an example that creates listings on a built-in test site (`fixtures/site`, user `demo`, password
`demo123`). From a repo checkout:

```sh
pnpm fixture &        # test site on http://127.0.0.1:4600 (use PORT=<n> pnpm fixture for another port)
baton automation add examples/upload-listing/upload-listing.ts
echo '{ "site": "http://127.0.0.1:4600", "listings": [{ "title": "Brass lamp", "price": 450, "category": "Home > Decor" }] }' > listings.json
baton run upload-listing --profile acct-a --input @listings.json --wait
```

If you installed Baton outside a checkout (`.tgz` or Nix), first set up an
[automations folder](automations.md#an-automations-folder) (`package.json` with `"type": "module"`, `npm install zod`,
and `baton link`), copy `examples/upload-listing/upload-listing.ts` from the repo into it, and pass that copy to
`baton automation add`. The test site (`pnpm fixture`) still runs from a checkout.

## Take over and finish the run

Because `acct-a` isn't signed in to the test site, `baton run … --wait` exits with code **4** and status
**needs takeover** (`Signed out of the site: sign in from View browser`).

1. Open the web UI (`http://127.0.0.1:4700`), go to **Runs**, and open the run.
2. Click **Take control** (this gives you control and opens the live browser; you can also click **View browser** to
   watch and **Take control** from the top bar).
3. Sign in to the test site with `demo` / `demo123`.

The example tells Baton what "solved" looks like (`until`), so the bar says **Solved.** and the run resumes by itself
after 5 seconds; for other takeovers you click **Resume**. The example also closes the test site's popups by itself
(`screens`). When it finishes, `baton runs show <run-id>` shows status `done` and `result: {"created":["1"]}`.

You (or an AI agent) can also take over from the CLI with `baton takeover claim <run-id>`, `baton page …`, and
`baton resume <run-id>` — see [takeover.md](takeover.md), [agents.md](agents.md), and [mcp.md](mcp.md).

Next: [set up a folder for your own automations](automations.md#an-automations-folder) and write one.
