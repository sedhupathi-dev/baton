# Baton

Self-hosted handover server for Playwright automations: scripts run as steps, and on anything unexpected control
passes to a human (live web UI) or an agent (MCP/CLI/API), then back to the script. Design: `docs/design.md`.
Releases: `docs/releasing.md` (`pnpm release`).

## Contributions

Bug reports are welcome. Code from outside isn't accepted yet: don't open pull requests from forks.

## Rules

- Examples, tests and docs use neutral, generic names (`app.example.com`, `upload-listing`, profiles `acct-a`, group
  `team`); avoid marketplace wording.
- No built-in AI. Baton raises events; agents are reached through hooks, MCP and the API.
- The CLI and MCP are thin clients of the HTTP API. All logic lives in the server.
- Never commit secrets, tokens or real account data.
- Every bug fix includes a test that fails without the fix.

## Architecture

pnpm workspace; the import rules are enforced by Biome.

| Package | Job | May import |
|---|---|---|
| `packages/shared` | zod schemas, API contract, shared types | nothing from baton |
| `packages/sdk` | what automations import (`defineAutomation`, helpers) | shared |
| `packages/server` | scheduler, store, browser manager, runner, hooks, HTTP | shared, sdk, mcp |
| `packages/cli` | the `baton` command: an HTTP API client | shared, mcp (never server) |
| `packages/mcp` | the MCP server: an HTTP API client | shared (never server) |
| `packages/web` | React + Vite web UI | shared (never server) |
| `packages/baton` | the published package: the `baton` command and the SDK | sdk, cli, server |
| `fixtures/site` | the test site (popups, OTP, changed page, latency, errors) | nothing from baton |

## Code

- TypeScript (strict), ESM, Node ≥ 24; Node runs `.ts` directly (erasable syntax only).
- Modular: small modules with one job and explicit interfaces; no module reaches into another's internals.
  Core logic (scheduler, step runner, store, browser manager) is pure or dependency-injected so it's testable
  without a browser; I/O sits at the edges.
- Reusable: shared types and schemas (zod) are defined once and used by server, CLI, web UI and SDK.
- Tests with vitest next to the code; browser tests run against `fixtures/site`.

## Checks

- `pnpm install`, then `pnpm check` (typecheck, lint, tests) while working.
- Before committing a finished change: `pnpm verify` (also builds and scans for secrets). Browser tests need Chrome and Xvfb;
  `pnpm smoke` checks that the machine can run them.
