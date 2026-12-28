#!/usr/bin/env node
import { cliConfigPath } from "@baton/shared/cli-config";
import { terminalPrompter } from "@baton/shared/terminal";
import { main } from "./main.ts";

// A reader that stops early (`baton runs list | head`) closes the pipe: stop quietly, like other command-line tools,
// instead of crashing on the next write.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
    process.exit(process.exitCode ?? 0);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

process.exitCode = await main(process.argv.slice(2), {
  io: { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`) },
  env: process.env,
  interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
  prompter: terminalPrompter(),
  configPath: cliConfigPath(),
  readStdin,
});
