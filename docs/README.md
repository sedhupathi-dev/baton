# Baton docs

Baton runs your Playwright automations as named steps in real browsers, one browser profile per account. When a
step meets something unexpected, the run stops on that screen and waits; a person (in the web UI) or an AI agent
(through MCP, the CLI or the HTTP API) takes control, fixes it, and hands the run back to the script at a step.

## First steps

1. [Getting started](getting-started.md): install, start the server, make a profile, run the example and finish a takeover.
2. [Writing automations](automations.md): setting up an automations folder (TypeScript, `baton link`), steps, input
   and state, `sensitive()` inputs, popups and warning screens, takeovers that resume by themselves, dropped
   connections, typing at a person's pace, items, restarts, `once` steps, breaks, actions.
3. [Running automations](running.md): starting runs from the CLI, the web UI and scripts; the queue, priority,
   start times, sharing a profile; logs and results.
4. [Takeovers](takeover.md): when a run stops, how a person takes control (on a computer or a phone), fixes the page
   and resumes it.

## AI agents and automation glue

5. [MCP server (`baton mcp` and `/api/mcp`)](mcp.md): expose each automation as one MCP tool, plus takeover tools,
   locally over stdio or over the network.
6. [Taking over a run (for AI agents)](agents.md): CLI takeover workflow and safety rules for agents.
7. [Agent token benchmark](benchmark.md): repeatable comparison of MCP character/token use across click-by-click and
   automation runs.
8. [Hooks](hooks.md): run a command or call a webhook when something happens (for example, start an agent on a takeover).

## Secrets and settings

9. [Secrets](secrets.md): encrypted credentials tied to allowed site origins, `fillSecret`, `sensitive()` inputs,
   masking and its limits.
10. [Profiles, groups and settings](settings.md): every setting, where it applies, per-profile proxies and defaults.

## Running as a server and for a team

11. [Server setup](server-setup.md): NixOS module, systemd service, Docker/Podman container, display modes, upgrades
    and rollbacks.
12. [Remote access](remote-access.md): reaching Baton through Tailscale, a VPN, an SSH tunnel, or a reverse proxy with
    https.
13. [Users and roles](users.md): admin, developer and operator, and what a role doesn't protect from.
14. [Licence](licence.md): offline-checked licence keys for team features.
15. [Takeover links](links.md): hand one waiting run to someone by pasting a link in a chat.
16. [Messages](messages.md): notify a Slack or Teams channel, or an email address, when a run needs someone.
17. [Audit log](audit.md): tamper-evident record of who did what; reading, checking and exporting it.

## Reference

- [Changelog](../CHANGELOG.md): what each release contains and changes.
- [CLI reference](cli.md)
- [HTTP API](api.md)

## How Baton is built

- [Design](design.md): the architecture and the decisions behind it.
- [Releasing](releasing.md): cutting a release (`pnpm release`), pushing it, deploying it.
