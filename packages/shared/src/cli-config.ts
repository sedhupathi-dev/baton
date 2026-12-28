import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

/**
 * Where the CLI keeps the server address and its token. Written by `baton login` (and by `baton init` on the server
 * machine). Node only: imported as `@baton/shared/cli-config`, never from the main entry, so the web UI can't pull it in.
 */
export const CliConfig = z.strictObject({ url: z.url(), token: z.string().min(1), tokenId: z.string().optional() });
export type CliConfig = z.infer<typeof CliConfig>;

export const cliConfigPath = (env: NodeJS.ProcessEnv = process.env) =>
  join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "baton", "cli.json");

export async function readCliConfig(path = cliConfigPath()): Promise<CliConfig | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const parsed = CliConfig.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} is not a valid baton CLI config; run \`baton login\` again`);
  return parsed.data;
}

export async function writeCliConfig(config: CliConfig, path = cliConfigPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(CliConfig.parse(config), null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

export async function removeCliConfig(path = cliConfigPath()): Promise<void> {
  await rm(path, { force: true });
}

/** The address a client on this machine should use for a server listening on `host`. */
export const localUrl = (host: string, port: number) => `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;

/** Where `baton serve` keeps its data by default (`BATON_HOME`, else ~/.baton). The server uses the same rule. */
export const batonHome = (env: NodeJS.ProcessEnv = process.env) => resolve(env.BATON_HOME ?? join(homedir(), ".baton"));
/** The local API socket of the server using that home. */
export const localSocketPath = (env: NodeJS.ProcessEnv = process.env) => join(batonHome(env), "baton.sock");
