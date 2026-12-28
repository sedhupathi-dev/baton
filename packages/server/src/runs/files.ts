import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LogLine, type RunFile } from "@baton/shared";

/** Names a run process may write in its folder: no paths, nothing hidden. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
export const isRunFileName = (name: string) => FILE_NAME.test(name) && !name.includes("..");

/** One run's folder: logs, console output and captured files. Only the server writes here. */
export function runFolder(dir: string) {
  const ensure = () => mkdir(dir, { recursive: true, mode: 0o700 });
  const appendLine = async (name: string, value: unknown) => {
    await ensure();
    await appendFile(join(dir, name), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  };
  return {
    dir,
    appendLog: (line: LogLine) => appendLine("log.jsonl", line),
    appendConsole: (entry: unknown) => appendLine("console.jsonl", entry),
    async write(name: string, data: Uint8Array) {
      if (!isRunFileName(name)) throw new Error(`refused file name "${name}"`);
      await ensure();
      await writeFile(join(dir, name), data, { mode: 0o600 });
    },
    async files(): Promise<RunFile[]> {
      const names = await readdir(dir).catch(() => [] as string[]);
      const out: RunFile[] = [];
      for (const name of names.sort()) {
        if (!isRunFileName(name)) continue;
        const s = await stat(join(dir, name)).catch(() => null);
        if (s?.isFile()) out.push({ name, size: s.size });
      }
      return out;
    },
    /** The path of a file that exists in the folder, or null. */
    async path(name: string): Promise<string | null> {
      if (!isRunFileName(name)) return null;
      const p = join(dir, name);
      return (await stat(p).catch(() => null))?.isFile() ? p : null;
    },
    /** Log lines from index `after` on. Lines that don't parse are skipped, not fatal. */
    async log(after = 0): Promise<{ lines: LogLine[]; next: number }> {
      const text = await readFile(join(dir, "log.jsonl"), "utf8").catch(() => "");
      const raw = text.split("\n").filter((l) => l.length > 0);
      const lines: LogLine[] = [];
      for (const l of raw.slice(after)) {
        try {
          const parsed = LogLine.safeParse(JSON.parse(l));
          if (parsed.success) lines.push(parsed.data);
        } catch {
          // a line cut off by a crash
        }
      }
      return { lines, next: Math.max(after, raw.length) };
    },
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
export type RunFolder = ReturnType<typeof runFolder>;
