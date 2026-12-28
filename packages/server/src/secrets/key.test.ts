import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEY_BYTES, keyIdOf } from "./crypto.ts";
import { createKeyManager, SecretKeyError, takeSecretKeyFromEnv } from "./key.ts";

let dir: string;
let keyFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-key-"));
  keyFile = join(dir, "secret.key");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("secrets key manager", () => {
  it("creates the key file once with mode 0600 under two parallel first writes", async () => {
    const km = createKeyManager({ keyFile });
    const [a, b] = await Promise.all([km.getOrCreateForWrite(false), km.getOrCreateForWrite(false)]);
    expect(a.keyId).toBe(b.keyId);
    expect(a.key.equals(b.key)).toBe(true);
    expect(a.source).toBe("file");

    const st = await stat(keyFile);
    expect(st.mode & 0o777).toBe(0o600);
    // No leftover temp files.
    expect(await readdir(dir)).toEqual(["secret.key"]);
  });

  it("never overwrites an existing key file even across separate managers racing", async () => {
    const km1 = createKeyManager({ keyFile });
    const km2 = createKeyManager({ keyFile });
    const [a, b] = await Promise.all([km1.getOrCreateForWrite(false), km2.getOrCreateForWrite(false)]);
    expect(a.keyId).toBe(b.keyId);
    expect(a.key.equals(b.key)).toBe(true);
    const onDisk = (await readFile(keyFile, "utf8")).trim();
    expect(Buffer.from(onDisk, "base64").equals(a.key)).toBe(true);
  });

  it("refuses to create a new key when encrypted secrets already exist", async () => {
    const km = createKeyManager({ keyFile });
    await expect(km.getOrCreateForWrite(true)).rejects.toThrow(SecretKeyError);
    await expect(km.getOrCreateForWrite(true)).rejects.toThrow(/missing.*already exist/i);
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses to read when key file is missing", async () => {
    const km = createKeyManager({ keyFile });
    await expect(km.getForRead()).rejects.toThrow(SecretKeyError);
    expect(await readdir(dir)).toEqual([]);
  });

  it("uses BATON_SECRET_KEY from environment without touching disk", async () => {
    const raw = randomBytes(KEY_BYTES);
    const km = createKeyManager({ keyFile, envKey: raw.toString("base64") });
    const loaded = await km.getOrCreateForWrite(false);
    expect(loaded.source).toBe("env");
    expect(loaded.key.equals(raw)).toBe(true);
    expect(loaded.keyId).toBe(keyIdOf(raw));
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects wrong length or non-base64 key without quoting the value", async () => {
    const badEnv = "NOT_A_VALID_SECRET_KEY_VALUE_1234";
    const kmBad = createKeyManager({ keyFile, envKey: badEnv });
    try {
      await kmBad.getOrCreateForWrite(false);
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SecretKeyError);
      expect((e as Error).message).not.toContain(badEnv);
    }

    const shortKey = randomBytes(16).toString("base64");
    const kmShort = createKeyManager({ keyFile, envKey: shortKey });
    try {
      await kmShort.getOrCreateForWrite(false);
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SecretKeyError);
      expect((e as Error).message).toContain("32 bytes");
      expect((e as Error).message).not.toContain(shortKey);
    }
  });

  it("rejects a key file with unsafe permissions", async () => {
    await writeFile(keyFile, `${randomBytes(KEY_BYTES).toString("base64")}\n`, { mode: 0o600 });
    await chmod(keyFile, 0o644);
    const km = createKeyManager({ keyFile });
    await expect(km.getForRead()).rejects.toThrow(/permissions 0644/i);
  });

  it("rejects a key that does not match the stored key id", async () => {
    const k1 = randomBytes(KEY_BYTES);
    const k2 = randomBytes(KEY_BYTES);
    const km = createKeyManager({ keyFile, envKey: k2.toString("base64") });
    const loaded = await km.getForRead();
    expect(() => km.assertMatches(loaded, keyIdOf(k1))).toThrow(/does not match/i);
  });

  it("reads and deletes BATON_SECRET_KEY from the environment", () => {
    const env: NodeJS.ProcessEnv = { BATON_SECRET_KEY: "abc", OTHER: "keep" };
    expect(takeSecretKeyFromEnv(env)).toBe("abc");
    expect("BATON_SECRET_KEY" in env).toBe(false);
    expect(env.OTHER).toBe("keep");
  });
});
