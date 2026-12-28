import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readAllStdin, terminalPrompter } from "./terminal.ts";

/** A pretend terminal: what's typed goes in `input`; `output` collects what was printed; raw mode is recorded. */
function fakeTerminal(isTTY = true) {
  const input = Object.assign(new PassThrough(), { isTTY, rawModes: [] as boolean[] });
  const tty = Object.assign(input, {
    setRawMode(on: boolean) {
      input.rawModes.push(on);
      return tty;
    },
  });
  let printed = "";
  const output = Object.assign(new PassThrough(), { isTTY });
  output.on("data", (c) => {
    printed += String(c);
  });
  return {
    prompter: terminalPrompter(tty as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream),
    type: (text: string) => input.write(text),
    rawModes: input.rawModes,
    printed: () => printed,
  };
}

describe("askHidden", () => {
  it("reads a password without echoing it, with backspace, and restores the terminal", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.askHidden("Admin password:");
    t.type("secrez");
    t.type("\u007ft pass\r");
    expect(await answer).toBe("secret pass");
    expect(t.rawModes).toEqual([true, false]);
    await new Promise((r) => setImmediate(r));
    expect(t.printed()).toBe("Admin password: \n");
  });
  it("is cancelled by Ctrl+C", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.askHidden("Again:");
    t.type("abc\u0003");
    await expect(answer).rejects.toThrow("cancelled");
    expect(t.rawModes).toEqual([true, false]);
  });
  it("refuses without a terminal and says what to use instead", () => {
    expect(() => fakeTerminal(false).prompter.askHidden("Admin password:")).toThrow(/--password-stdin/);
  });
});

describe("ask and readAllStdin", () => {
  it("answers with the default when the line is empty", async () => {
    const t = fakeTerminal();
    const answer = t.prompter.ask("Port:", "4700");
    t.type("\n");
    expect(await answer).toBe("4700");
  });
  it("reads all of stdin without the final newline", async () => {
    const input = new PassThrough();
    input.end("a long password\n");
    expect(await readAllStdin(input as unknown as NodeJS.ReadStream)).toBe("a long password");
  });
});
