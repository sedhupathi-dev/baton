# Running baton on a server

Baton runs on a Linux machine without a desktop or a monitor. By default (`displayMode=auto`), browsers are headed
Chrome on a virtual display (Xvfb) that baton starts itself. You can also set `displayMode` in Settings (or
`baton config set displayMode=...`) to `window` to open normal windows on an X11 or Wayland desktop, or `headless` to
run without Xvfb or a desktop (the live view still works, though some sites treat headless browsers differently).
In `window` mode, keep the windows open: one behind another keeps sending its picture, but a minimised one may stand
still in the live view.

## Install on NixOS (the flake)

The repo is a flake: `packages.<system>.default` is baton (with its own Node and Xvfb), `nixosModules.default` runs
it as a service. In the machine's flake:

```nix
inputs.baton = {
  url = "github:sedhupathi-dev/baton";   # a release tag: github:sedhupathi-dev/baton/vX.Y.Z
  inputs.nixpkgs.follows = "nixpkgs";
};

# in the machine's modules:
imports = [ inputs.baton.nixosModules.default ];
services.baton = {
  enable = true;
  user = "alice";                 # runs as this account; BATON_HOME is ~/.baton
  host = "0.0.0.0";               # for the LAN; the module doesn't open the port in the firewall
  browser = pkgs.google-chrome;   # default pkgs.chromium; Google Chrome needs allowUnfree
};
```

The module installs `baton` for everyone, runs `baton serve` as a system service under that account (it starts at
boot; browsers survive a restart of the service), adds Noto fonts (`fonts = false` to skip them) and sets
`BATON_PACKAGE` for `baton link`. A command [hook](hooks.md) run by the service finds `sh`, `baton`, the browser and
basic tools on its `PATH`; give full paths for anything else. Then once, as that user: `baton init` for the admin password (the address and port
come from the module).

- **Update:** if `url` names a release tag, move it; then `nix flake update baton` and `nixos-rebuild switch` (how releases are
  made and deployed: [releasing.md](releasing.md)). **Roll back:** the
  previous NixOS generation, and the database backup if the update changed the database
  ([Upgrading and going back](#upgrading-and-going-back)).
- **Logs:** `journalctl -u baton -f`.
- The repo's VM test of the module: `nix build .#checks.x86_64-linux.module -L`.

## Install on other Linux

Needs Node ≥ 24, Xvfb and Google Chrome (or Chromium), plus normal desktop fonts:

```sh
# Ubuntu / Debian
sudo apt install xvfb fonts-noto-core fonts-noto-color-emoji
# Google Chrome: https://www.google.com/chrome/ (the .deb adds Google's apt repository for updates)
```

### Install with npm

From a packed release file (`.tgz`, built with `pnpm release:build` and `npm pack`):

```sh
npm install -g ./thirailabs-baton-<version>.tgz
```

With Nix installed: `nix profile add github:sedhupathi-dev/baton`. Without it,
run baton from a checkout: `pnpm install && pnpm build`, then use `node packages/baton/src/bin.ts` where these docs
say `baton`.

Check that the machine can run baton's browsers: `pnpm smoke` (in a checkout).

## Run in a container (Docker or Podman)

`docker/Dockerfile` and `docker/compose.yaml` run baton in a container with Node 24, Debian's Chromium, Xvfb, Noto
fonts (including emoji), and `tini` as PID 1, as the non-root `node` user. Everything baton stores lives on the
`baton-data` volume at `/data` (mode `0700`).

### Install and first start

Create an automations folder (mounted read-only at `/automations` inside the container) and start the stack:

```sh
mkdir -p docker/automations
docker compose -f docker/compose.yaml up -d --build
# or with Podman:
podman-compose -f docker/compose.yaml up -d --build
```

Set `BATON_AUTOMATIONS_DIR` if your automations live elsewhere, and `BATON_PORT` to use another local port (default
`4700`).

On first start there is no admin password yet: baton refuses web sign-in (`403`) and unauthenticated API calls (`401`),
so nobody can claim the server through the web page. Set the admin password once from the host:

```sh
docker compose -f docker/compose.yaml exec baton baton init
# or non-interactively:
printf '%s' 'your-long-password' | docker compose -f docker/compose.yaml exec -i baton baton init --yes --password-stdin
```

CLI commands run inside the container talk over `/data/baton.sock` and need no sign-in:

```sh
docker compose -f docker/compose.yaml exec baton baton status
docker compose -f docker/compose.yaml exec baton baton automation add /automations/upload-listing.ts
```

Automations in `/automations` can import `@thirailabs/baton` and `zod` without a separate `node_modules` folder. Make
sure the host automations folder and its files are readable by the container's `node` user (for example `chmod -R a+rX`
when running rootless Podman).

### Reaching it from another computer

`docker/compose.yaml` publishes the port on `127.0.0.1` only (`127.0.0.1:4700:4700`).

> **Warning:** Do **not** publish the port on `0.0.0.0`. Behind a published container port, every incoming connection
> arrives with a private container-network address (such as `10.0.2.100` in rootless Podman or `172.16.0.0/12` in
> Docker). Baton's LAN check accepts private addresses, so it cannot tell a remote visitor from a local one there.
> Publishing on `0.0.0.0` opens baton to everyone who can reach the host.

Reach the web UI from another machine over an SSH tunnel instead:

```sh
ssh -L 4700:127.0.0.1:4700 <server>
```

Then open `http://127.0.0.1:4700` in your local browser.

### Update, backup, and going back

- **Update:** fetch the newer tag or commit and rebuild:
  ```sh
  docker compose -f docker/compose.yaml up -d --build
  ```
  Profiles, runs, settings, and the admin password stay in the `baton-data` volume across `compose stop`, `compose down`
  (without `-v`), and `compose up`. The image sets `BATON_CLOSE_BROWSERS_ON_STOP=1` (with `stop_grace_period: 30s` in
  `compose.yaml`), so a normal stop cleanly closes open browsers and flushes fresh cookies before the container exits.
  After an abrupt kill or power cut, baton cleans stale Chrome profile locks left by the old container's hostname
  automatically on startup (though the last few seconds of unsaved cookies may be lost).
- **Restarting after a reboot:** with Docker, `restart: unless-stopped` starts the container again at boot. With
  rootless Podman (4.9), `restart: unless-stopped` alone does **not** restart containers after a reboot because no
  rootless daemon runs at boot—use a systemd user service (or Podman Quadlet) with `sudo loginctl enable-linger "$USER"`.
- **Backup the volume:** the archive contains the database, admin password hash, and browser profiles (including
  sign-ins and cookies), so create it readable only by its owner (`umask 077`, mode `0600`). Stop the container first so
  SQLite and Chrome profiles are quiet, replacing `<project>_baton-data` with the volume name from `docker volume ls` /
  `podman volume ls`:
  ```sh
  docker compose -f docker/compose.yaml stop
  (umask 077 && docker run --rm -v <project>_baton-data:/data:ro baton:local \
    tar -czf - -C /data . > baton-data-backup.tar.gz)
  docker compose -f docker/compose.yaml up -d
  ```
- **Restore the volume:** stop the container, clear `/data` and extract the archive back into the volume, then start it
  again:
  ```sh
  docker compose -f docker/compose.yaml stop
  docker run --rm -i -v <project>_baton-data:/data baton:local \
    sh -c 'find /data -mindepth 1 -delete && tar -xzf - -C /data' < baton-data-backup.tar.gz
  docker compose -f docker/compose.yaml up -d
  ```
- **Going back after a database migration:** stop the container, restore either a full volume backup (above) or one of
  baton's automatic `baton.db.bak-*` copies inside `/data` (removing `baton.db-wal` and `baton.db-shm` as described in
  [Upgrading and going back](#upgrading-and-going-back)), check out the older version, and run
  `docker compose -f docker/compose.yaml up -d --build`.

### Chromium sandbox notes

The compose file runs Chromium with its own sandbox enabled (seccomp-bpf + PID/user namespaces) and `shm_size: 1gb`—without
`--no-sandbox`, `--privileged`, host networking, or a mounted container socket.

- Verified on **Ubuntu 24.04** (with `kernel.apparmor_restrict_unprivileged_userns=1`) using rootless **Podman 4.9.3**
  and `podman-compose` 1.0.6 with default container settings.
- **Other host distributions and Docker (including Docker's default seccomp profile) have not been tested here.** Do not
  assume Docker's default seccomp profile or another host's kernel/AppArmor settings allow Chromium's sandbox syscalls
  without testing on that host (`pnpm docker:test` runs the full container check against whichever of `docker` or
  `podman` is installed).

## Set up

```sh
baton init                 # listen address (default 127.0.0.1; 0.0.0.0 for the LAN), port (4700), admin password
baton serve                # start in the foreground
```

On a headless server, over SSH, under systemd, in CI, or in a container, `baton serve` does not try to open a browser.
On a desktop you can suppress auto-open with `--no-open` or `BATON_OPEN=0`.

`baton …` commands on the server machine need no sign-in: they reach the server through its socket
(`BATON_HOME/baton.sock`, owner-only). From another machine, run them over ssh (`ssh <server> baton runs list`), or
open `http://<server>:4700` in a browser for the web UI (admin password). Baton only answers this machine and
private LAN addresses, unless a proxy is set up ([remote-access.md](remote-access.md)). Calling the API with a token from another machine (`baton login --url …`) works only after
turning on the `remoteApi` setting.

Everything baton keeps is in `BATON_HOME` (default `~/.baton`, readable only by you).

## As a service on other Linux (systemd)

A user service that starts at boot (also after a power cut) and keeps browsers alive across restarts:

```ini
# ~/.config/systemd/user/baton.service
[Unit]
Description=baton
After=network-online.target

[Service]
ExecStart=/usr/bin/env node %h/baton/packages/baton/src/bin.ts serve   # or the path of an installed `baton`
Restart=on-failure
RestartSec=5
UMask=0077
# Browsers are separate processes. Without this, `systemctl restart` would kill them with the server;
# with it, the restarted server reattaches to them. The watchdog closes them if baton stays down.
KillMode=process

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now baton
sudo loginctl enable-linger "$USER"   # start user services at boot, without anyone logging in
journalctl --user -u baton -f         # the server log
```

## Upgrading and going back

A new version may change the database. The first time it starts (`baton serve` or `baton init`), it copies the
database beside it, checks the copy, and only then changes it. The log has one line with the copy's path:
`BATON_HOME/baton.db.bak-<last change it had>-<time in UTC>`. The newest 3 copies are kept (while an upgrade keeps
failing, also those from before earlier upgrades). Browsers stay open through an upgrade; the watchdog is
stopped for it and started again. Database backups never contain the secret encryption key—back up
`BATON_HOME/secret.key` (or `BATON_SECRET_KEY`) separately ([secrets.md](secrets.md)).

If the new version has no pending database migrations, it does not make a copy. The database is unchanged, so
there is no backup to restore when going back.

If the copy or the upgrade fails, baton doesn't start, the database is as it was, and the error says why. Fix that
and start again, or go back to the older version (nothing to restore then). If a server is still running with the
same `BATON_HOME`, stop it first.

To go back **after a successful upgrade**, restore the copy. Everything recorded in the database since the upgrade
(runs, events, profiles, settings, users, secrets, audit entries, takeover links and channels) is left behind. Files
written outside the database (such as `secret.key`, browser profile cookies, and run logs or screenshots under
`BATON_HOME/runs/`) stay on disk.

1. Stop the server (`systemctl --user stop baton`; on NixOS `sudo systemctl stop baton`).
2. Stop the watchdog, which also has the database open. `pgrep -af 'watchdog(-main\.ts|\.js) '` lists watchdogs
   with their `BATON_HOME` at the end; `kill <number>` for yours. Open browsers stay open.
3. Put the current database aside and copy the backup in its place. `-wal` and `-shm` belong to the current database
   and must go with it: left behind, SQLite would apply them to the restored one. Set `backup` to the file you want:
   Skip this step if the upgrade had no pending migrations and made no backup.

   ```sh
   cd "${BATON_HOME:-$HOME/.baton}"
   ls baton.db.bak-*    # the backups
   backup=baton.db.bak-0007_handover_at_end-20260101T000000.000Z
   if [ -f "$backup" ]; then
     old=$(mktemp -d before-restore-XXXXXX)
     for f in baton.db baton.db-wal baton.db-shm; do
       if [ -e "$f" ]; then mv "$f" "$old/"; fi
     done
     cp "$backup" baton.db
     chmod 600 baton.db
   else
     echo "no such backup: $backup"
   fi
   ```

4. Install the older version (NixOS: the previous generation, or move the tag in `url` back; a checkout: check out
   the older tag, then `pnpm install && pnpm build`) and start it. Delete the `before-restore-…` folder when you no
   longer need it.

An older version refuses a database that a newer one has changed, so it can't be started on it by mistake.

## Keep Chrome up to date

An old Chrome version misses security fixes, and websites stop supporting it. On Ubuntu, unattended upgrades install
security updates from Ubuntu's own repositories only; add Google's repository to them, or update Chrome on a schedule.

## What baton changes in Chrome's settings

Before each launch baton turns off one setting in the profile: Chrome's check for leaked passwords. After a sign-in it
sends an encrypted form of the user name and password to Google, and can open a "change your password" window that blocks
the page. A script can't close that window, and the live view can't show it. All other settings stay as they are.
