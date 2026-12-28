import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseLicenceKey } from "./format.ts";

const SCRIPT = fileURLToPath(new URL("../../../../scripts/licence.mjs", import.meta.url));
const run = async (...args: string[]) => (await promisify(execFile)(process.execPath, [SCRIPT, ...args])).stdout;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-licence-script-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

// Each call starts Node, which takes a while on a busy machine.
describe("scripts/licence.mjs", { timeout: 60_000 }, () => {
  it("makes a key pair and signs keys that the server's check accepts", async () => {
    const folder = join(dir, "keys");
    const made = await run("make-keys", folder);
    const keyId = made.match(/keyId: "([0-9a-f]{16})"/)?.[1] ?? "";
    const privateFile = join(folder, "licence-private.pem");
    expect((await stat(privateFile)).mode & 0o777).toBe(0o600);
    const publicKey = await readFile(join(folder, "licence-public.pem"), "utf8");

    const key = await run("sign", "--key", privateFile, "--holder", "Example Team", "--seats", "3", "--days", "30");
    const parsed = parseLicenceKey(key, [{ keyId, publicKey }]);
    expect(parsed).toMatchObject({ ok: true, payload: { keyId, holder: "Example Team", seats: 3, plan: "team", graceDays: 14 } });
    if (!parsed.ok) return;
    expect(Date.parse(parsed.payload.expiresAt) - Date.parse(parsed.payload.issuedAt)).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("never overwrites a key, and refuses what the server would refuse", async () => {
    await run("make-keys", dir);
    const privateFile = join(dir, "licence-private.pem");
    const before = await readFile(privateFile, "utf8");
    await expect(run("make-keys", dir)).rejects.toThrow(/not overwriting/);
    expect(await readFile(privateFile, "utf8")).toBe(before);

    const sign = (...args: string[]) => run("sign", "--key", privateFile, "--holder", "Example Team", ...args);
    await expect(sign("--seats", "0", "--days", "30")).rejects.toThrow(/--seats/);
    await expect(sign("--seats", "1", "--days", "1.5")).rejects.toThrow(/--days/);
    await expect(sign("--seats", "1", "--days", "30", "--grace", "91")).rejects.toThrow(/graceDays/);
  });
});
