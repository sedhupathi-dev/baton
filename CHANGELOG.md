# Changelog

## 0.3.0 (not released yet)

First public version.

### Automations and runs
- Playwright scripts run as named steps in real Chrome or Chromium, one browser profile per account, with a queue,
  priorities, start times, breaks, per-item work and steps that are never repeated blindly.
- Popup and warning screen handling, retries after dropped connections, a browser limit and run statistics.

### Takeovers
- A stuck run waits on its screen. A person takes over in the live view (also from a phone), with downloads and copying
  of selected text, or a run resumes by itself once an `until` check passes.
- One-time takeover links (team licence).

### AI agents
- MCP over stdio and HTTP (off by default), the CLI and the HTTP API; limited agent tokens.
- Page snapshots, element refs and batched page commands.
- Per profile, group or globally: what agents may do (`agentAccess`: `full`, `fix` or `none`), and a description
  (`about`) that tells them which profile to use. Once either is set, an earlier copy of Baton can't read that
  profile, group or global setting: unset both before going back (for a profile in the trash: restore it first). Update the CLI on other machines together with the server.

### Secrets
- Encrypted secrets tied to site origins, `sensitive()` inputs, masked logs and results, covered screenshots.

### Teams
- Users and roles, Slack, Teams and email messages, per-profile proxies and a tamper-evident audit log (team licence).

### Server
- Install from a git checkout, a Nix flake with a NixOS module, an npm package file or a Docker/Podman container.
- Display modes `xvfb`, `window` and `headless`; web UI and CLI settings; database backups before migrations.
- Remote access through a VPN, an SSH tunnel, Tailscale or an https reverse proxy.

### Limits
- Linux only. A password is at most 1024 characters; a `role` given to a page command is a single word of letters.
- What else to know: [limits](README.md#limits).
