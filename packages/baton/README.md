# @thirailabs/baton

Self-hosted handover server for Playwright automations. Scripts run as named steps in a real browser; when something
unexpected happens, control passes to a person (live in the web UI) or an AI agent (through the API/CLI), then back to
the script.

## What you need

- Linux (baton runs headed browsers on a virtual display, Xvfb)
- Node.js 24 or newer
- Google Chrome (or Chromium) and Xvfb, plus normal desktop fonts:

```sh
# Ubuntu / Debian
sudo apt install xvfb fonts-noto-core fonts-noto-color-emoji
# Google Chrome: https://www.google.com/chrome/ (on Debian also: sudo apt install chromium)
```

## Install

Install from a packed `.tgz` release file:

```sh
npm install -g ./thirailabs-baton-<version>.tgz
```

## Start the server

```sh
baton init     # choose listen address, port (default 4700) and admin password
baton serve    # start the server in the foreground
```

Everything baton keeps (database, browser profiles, run files) lives in `~/.baton` (`BATON_HOME` to change it),
readable only by you. To import `@thirailabs/baton` from an automations folder, run `baton link` in that folder.

## Licence

Source-available under the [Business Source License 1.1](https://github.com/sedhupathi-dev/baton/blob/main/LICENSE): free for personal use, trying it out and
development; production use in an organisation needs a [commercial licence](https://github.com/sedhupathi-dev/baton/blob/main/COMMERCIAL-LICENSE.md). Each version
becomes open source (Apache 2.0) two years after its release.
