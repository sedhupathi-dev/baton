import { parseArgs } from "node:util";
import { type Prompter, readAllStdin, terminalPrompter } from "@baton/shared/terminal";
import { startServer } from "../app.ts";
import { MIN_PASSWORD_LENGTH } from "../auth/service.ts";
import { defaultHome, homePaths } from "../config/home.ts";
import { readServerConfig } from "../config/server-config.ts";
import { runInit } from "../init.ts";
import { isInContainer, spawnUiOpener, type UiStarter, uiOpener, uiUrl } from "./open-ui.ts";

export type ServerCommandIo = {
  out: (line: string) => void;
  err: (line: string) => void;
  prompter?: Prompter;
  env?: NodeJS.ProcessEnv;
  /** `serve` runs until this settles (default: SIGTERM or SIGINT). */
  until?: Promise<void>;
  /** Overrides for desktop UI auto-open (mainly for tests). */
  interactive?: boolean;
  platform?: NodeJS.Platform;
  inContainer?: boolean;
  openUi?: UiStarter;
};

/** Commands that run on the server machine itself, not through the API. */
export const SERVER_COMMANDS = ["serve", "init"] as const;

const HELP: Record<(typeof SERVER_COMMANDS)[number], string> = {
  serve: `usage: baton serve [options]

Start the server in the foreground (on the server machine).

  --home <folder>            Where baton keeps everything (default: BATON_HOME, or ~/.baton)
  --host <address>           Listen here, this time only (default: BATON_HOST, or what \`baton init\` saved)
  --port <port>              The same for the port (default: BATON_PORT, or what \`baton init\` saved)
  --open, --no-open          Open the web UI in your browser, or don't (default: only on a desktop, from a terminal)
  --close-browsers-on-stop   Close open browsers when the server stops, instead of leaving them running`,
  init: `usage: baton init [options]

Set up this machine as the server. Asks for what isn't given; run it again to change it.

  --home <folder>     Where baton keeps everything (default: BATON_HOME, or ~/.baton)
  --host <address>    Listen here: 127.0.0.1 for this machine only, 0.0.0.0 for the local network
  --port <port>       The port (4700 the first time)
  --password-stdin    Read the admin password from standard input
  --keep-password     Leave the admin password as it is
  -y, --yes           Ask nothing`,
};

const parsePort = (value: string | undefined, what: string) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new Error(`${what} must be a port number (1–65535), got ${value}`);
  return n;
};

async function serveCommand(argv: string[], io: ServerCommandIo): Promise<number> {
  const env = io.env ?? process.env;
  const desktopEnv: NodeJS.ProcessEnv = { ...env };
  const { values } = parseArgs({
    args: argv,
    allowNegative: true,
    options: {
      home: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      open: { type: "boolean" },
      "close-browsers-on-stop": { type: "boolean" },
    },
  });
  const home = values.home ?? defaultHome(env);
  const saved = await readServerConfig(homePaths(home).config);
  const host = values.host ?? env.BATON_HOST ?? saved?.host ?? "127.0.0.1";
  const port = parsePort(values.port, "--port") ?? parsePort(env.BATON_PORT, "BATON_PORT") ?? saved?.port ?? 4700;
  const closeBrowsersOnStop =
    values["close-browsers-on-stop"] ?? (env.BATON_CLOSE_BROWSERS_ON_STOP === "1" || env.BATON_CLOSE_BROWSERS_ON_STOP === "true");
  if (!saved) io.err(`no ${homePaths(home).config} yet; run \`baton init\` to set the address and admin password`);
  const server = await startServer({
    home,
    host,
    port,
    trustedProxies: saved?.trustedProxies,
    publicUrl: saved?.publicUrl,
    closeBrowsersOnStop,
    log: (line) => io.err(`[baton] ${line}`),
  });
  const url = uiUrl(host, port);
  const opener = uiOpener({
    flag: values.open,
    env: desktopEnv,
    interactive: io.interactive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY),
    platform: io.platform ?? process.platform,
    inContainer: io.inContainer ?? isInContainer(),
  });
  if (opener) {
    let reported = false;
    const reportFailure = (reason?: string) => {
      if (reported) return;
      reported = true;
      const why = reason ? ` (${reason})` : "";
      io.err(`[baton] could not open the web UI${why}; open ${url} in a browser`);
    };
    const starter = io.openUi ?? spawnUiOpener;
    try {
      starter(opener.file, [...opener.args, url], { env: desktopEnv, onError: reportFailure });
    } catch (e) {
      reportFailure(e instanceof Error ? e.message : String(e));
    }
  } else if (values.open === true) {
    io.err(`[baton] cannot open the web UI (no Linux desktop session); open ${url} in a browser`);
  }
  await (io.until ??
    new Promise<void>((resolve) => {
      const stop = () => resolve();
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    }));
  io.err(
    closeBrowsersOnStop
      ? "[baton] stopping; closing open browsers"
      : "[baton] stopping; open browsers keep running and are picked up at the next start",
  );
  await server.stop();
  return 0;
}

async function initCommand(argv: string[], io: ServerCommandIo): Promise<number> {
  const env = io.env ?? process.env;
  const { values } = parseArgs({
    args: argv,
    options: {
      home: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "password-stdin": { type: "boolean" },
      "keep-password": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
    },
  });
  const home = values.home ?? defaultHome(env);
  const prompter = io.prompter ?? terminalPrompter();
  const saved = await readServerConfig(homePaths(home).config);
  const interactive = !values.yes;

  const host =
    values.host ?? (interactive ? await prompter.ask("Listen address (0.0.0.0 for the LAN):", saved?.host ?? "127.0.0.1") : undefined);
  const port = parsePort(values.port ?? (interactive ? await prompter.ask("Port:", String(saved?.port ?? 4700)) : undefined), "port");

  let password: string | undefined;
  if (values["password-stdin"]) password = await readAllStdin();
  else if (!values["keep-password"] && interactive) {
    const first = await prompter.askHidden(`Admin password (at least ${MIN_PASSWORD_LENGTH} characters, empty keeps the current one):`);
    if (first) {
      if ((await prompter.askHidden("Again:")) !== first) {
        io.err("the passwords don't match; nothing was changed");
        return 1;
      }
      password = first;
    }
  }

  const result = await runInit({ home, host, port, password });
  io.out(`baton is set up in ${home}`);
  io.out(
    `  web UI on http://${result.config.host}:${result.config.port}${result.passwordChanged ? " (sign in with the admin password)" : ""}`,
  );
  io.out("  `baton …` commands on this machine need no sign-in (they use the server's local socket)");
  io.out("Next: `baton serve` (or install the systemd unit from docs/server-setup.md)");
  if (result.config.host === "127.0.0.1") io.out("Only this machine can reach it; run `baton init --host 0.0.0.0` to allow the LAN.");
  return 0;
}

/** Runs `serve` or `init`; returns the exit code. */
export async function runServerCommand(argv: string[], io: ServerCommandIo): Promise<number> {
  const [command, ...rest] = argv;
  const help = command === "serve" || command === "init" ? HELP[command] : undefined;
  if (help && (rest.includes("--help") || rest.includes("-h"))) {
    io.out(help);
    return 0;
  }
  // Everything baton writes (database, profiles, config) is for this user only.
  process.umask(0o077);
  try {
    if (command === "serve") return await serveCommand(rest, io);
    if (command === "init") return await initCommand(rest, io);
    io.err(`unknown server command: ${command ?? "(none)"}`);
    return 2;
  } catch (e) {
    io.err(`baton ${command}: ${(e as Error).message}`);
    if ((e as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      io.err(`\n${help}`);
      return 2;
    }
    return 1;
  }
}
