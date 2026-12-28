import { existsSync } from "node:fs";
import { type Client, createClient } from "@baton/shared";
import { type CliConfig, localSocketPath, readCliConfig } from "@baton/shared/cli-config";
import { localClient } from "@baton/shared/socket";
import type { Prompter } from "@baton/shared/terminal";

export type Io = { out: (line: string) => void; err: (line: string) => void };

export type CliDeps = {
  io: Io;
  env: NodeJS.ProcessEnv;
  /** True when a person is at the terminal (questions may be asked). */
  interactive: boolean;
  prompter: Prompter;
  configPath: string;
  fetch?: typeof globalThis.fetch;
  /** Reads stdin as UTF-8 text (used by `secret set --stdin`). */
  readStdin?: () => Promise<string>;
  /** Ends commands that follow something forever (`events --follow`); tests use it, a person presses Ctrl+C. */
  signal?: AbortSignal;
};

export type CliContext = CliDeps & {
  json: boolean;
  /** The server's client: a given URL (with a token), else the local socket; a clear error when there's neither. */
  client: () => Promise<Client>;
  config: () => Promise<CliConfig | null>;
};

/**
 * How the CLI reaches the server, first match wins: BATON_URL; the local socket of a server on this machine (no
 * token needed: only its owner can open it); a saved `baton login` to another machine. BATON_TOKEN, when set, is
 * the token used in all three.
 */
export function makeContext(deps: CliDeps, json: boolean): CliContext {
  const config = () => readCliConfig(deps.configPath);
  return {
    ...deps,
    json,
    config,
    async client() {
      const saved = await config();
      const remote = (url: string, token: string | undefined) => {
        if (!token) throw new Error(`no token for ${url}: run \`baton login --url ${url}\` (or set BATON_TOKEN)`);
        return createClient({ url, token, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      };
      // A token given in the environment always counts: falling back to another way in could give an agent full rights.
      const given = deps.env.BATON_TOKEN;
      if (given !== undefined && given.trim() === "") throw new Error("BATON_TOKEN is set but empty: give it a token, or unset it");
      if (deps.env.BATON_URL) return remote(deps.env.BATON_URL, given ?? saved?.token);
      const socket = localSocketPath(deps.env);
      if (existsSync(socket)) return localClient(socket, given);
      if (saved) return remote(saved.url, given ?? saved.token);
      throw new Error(
        `no baton server on this machine (${socket} is missing): start one with \`baton serve\`, set BATON_HOME to its folder, or connect to another machine with \`baton login --url <url>\``,
      );
    },
  };
}
