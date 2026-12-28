import { chmod, rm } from "node:fs/promises";
import { connect } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";
import { LOCAL_ENV } from "./web-auth.ts";

/** True when a server already answers on the socket (another `baton serve` with the same home). */
export function inUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

/**
 * Serves the API on a Unix socket that only the owner can open. Requests through it come from this machine's
 * owner (the CLI, hooks, MCP), so they need no token: the file's permissions are the check.
 */
export async function listenOnSocket(app: Hono, path: string): Promise<{ close: () => Promise<void> }> {
  if (await inUse(path)) throw new Error(`baton is already running with this home (${path} answers)`);
  await rm(path, { force: true }); // left by a server that stopped without cleaning up (power cut)
  const server = createAdaptorServer({ fetch: (req, env) => app.fetch(req, { ...(env as object), ...LOCAL_ENV }) });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  // The home folder is owner-only (checked at start), so nobody else could reach the socket before this either.
  await chmod(path, 0o600);
  return {
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(path, { force: true });
    },
  };
}
