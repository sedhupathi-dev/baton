/** Terminal questions for the CLI and the server commands. Node only: imported as `@baton/shared/terminal`. */
import { createInterface } from "node:readline/promises";

export type Prompter = {
  ask: (question: string, fallback?: string) => Promise<string>;
  /** Reads without echoing (passwords). */
  askHidden: (question: string) => Promise<string>;
};

/** Questions on the terminal. Hidden input switches the terminal to raw mode and prints nothing as you type. */
export function terminalPrompter(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Prompter {
  return {
    async ask(question, fallback) {
      const rl = createInterface({ input, output });
      try {
        const answer = (await rl.question(fallback ? `${question} [${fallback}] ` : `${question} `)).trim();
        return answer || fallback || "";
      } finally {
        rl.close();
      }
    },
    askHidden(question) {
      if (!input.isTTY) throw new Error("can't ask for a password without a terminal; use --password-stdin");
      output.write(`${question} `);
      input.setRawMode(true);
      input.resume();
      return new Promise((resolve, reject) => {
        let value = "";
        const onData = (chunk: Buffer) => {
          for (const ch of chunk.toString("utf8")) {
            if (ch === "\r" || ch === "\n") {
              done();
              resolve(value);
              return;
            }
            if (ch === "\u0003") {
              done();
              reject(new Error("cancelled"));
              return;
            }
            if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
            else value += ch;
          }
        };
        const done = () => {
          input.off("data", onData);
          input.setRawMode(false);
          input.pause();
          output.write("\n");
        };
        input.on("data", onData);
      });
    },
  };
}

export async function readAllStdin(input: NodeJS.ReadStream = process.stdin): Promise<string> {
  let text = "";
  for await (const chunk of input) text += String(chunk);
  return text.replace(/\r?\n$/, "");
}
