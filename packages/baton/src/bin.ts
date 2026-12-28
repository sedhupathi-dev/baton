#!/usr/bin/env node
// `baton serve`, `init` and `link` run on this machine itself; every other command is the API client.
import { fileURLToPath } from "node:url";

const command = process.argv[2];
if (command === "link") {
  const { linkPackage, packageToLink } = await import("./link.ts");
  const args = process.argv.slice(3);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "usage: baton link [dir]\n\nMake @thirailabs/baton importable in an automations folder (default: this one), linked to this baton.\n",
    );
  } else if (args.length > 1 || args[0]?.startsWith("-")) {
    process.stderr.write("usage: baton link [dir]\n");
    process.exitCode = 2;
  } else {
    // This file is src/bin.ts in a checkout and dist/bin.js in the built package: the package is one folder up.
    const running = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
    try {
      const r = await linkPackage(args[0] ?? ".", await packageToLink(process.env, running));
      process.stdout.write(`${r.link} -> ${r.target}${r.previous && r.previous !== r.target ? ` (was ${r.previous})` : ""}\n`);
      for (const w of r.warnings) process.stderr.write(`warning: ${w}\n`);
    } catch (e) {
      process.stderr.write(`error: ${(e as Error).message}\n`);
      process.exitCode = 1;
    }
  }
} else if (command === "serve" || command === "init") {
  const { runServerCommand } = await import("@baton/server/commands");
  process.exitCode = await runServerCommand(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
} else {
  await import("@baton/cli/bin");
}
