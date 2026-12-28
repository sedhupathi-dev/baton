import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { KEY_BYTES, keyIdOf } from "./crypto.ts";

export type KeySource = "env" | "file";

export type LoadedKey = {
  key: Buffer;
  keyId: string;
  source: KeySource;
};

/** Safe error thrown on key configuration/file issues: never quotes key bytes. */
export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Parses and validates a 32-byte base64-encoded key. Never quotes the input on error. */
export function parseSecretKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !STRICT_BASE64.test(trimmed)) {
    throw new SecretKeyError(`${label} must be 32 bytes encoded as base64`);
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length !== KEY_BYTES) {
    throw new SecretKeyError(`${label} must decode to ${KEY_BYTES} bytes (got ${buf.length})`);
  }
  return buf;
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Reads `BATON_SECRET_KEY` from `env` and deletes it from `env` immediately so child processes
 * (automations, hooks, browsers) never inherit the master key.
 */
export function takeSecretKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.BATON_SECRET_KEY;
  delete env.BATON_SECRET_KEY;
  return value;
}

/**
 * Loads `envKey` (when captured from `BATON_SECRET_KEY`) or `keyFile`, and creates `keyFile` atomically on the
 * first secret write when no secrets exist yet. Never overwrites an existing key file and never creates a new key
 * while encrypted secrets already exist.
 */
export function createKeyManager({ keyFile, envKey }: { keyFile: string; envKey?: string | undefined }) {
  let pendingCreate: Promise<LoadedKey> | null = null;

  async function readFromFile(): Promise<LoadedKey | null> {
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(keyFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SecretKeyError(`could not read secret key file ${keyFile}`);
    }
    if (!st.isFile()) {
      throw new SecretKeyError(`secret key path ${keyFile} is not a regular file`);
    }
    if (process.platform !== "win32") {
      const mode = st.mode & 0o777;
      if (mode !== 0o600 && mode !== 0o400) {
        throw new SecretKeyError(
          `secret key file ${keyFile} has unsafe permissions 0${mode.toString(8)}; set it to 0600 (chmod 600 ${keyFile})`,
        );
      }
    }
    let text: string;
    try {
      text = await readFile(keyFile, "utf8");
    } catch {
      throw new SecretKeyError(`could not read secret key file ${keyFile}`);
    }
    const key = parseSecretKey(text, `secret key file ${keyFile}`);
    return { key, keyId: keyIdOf(key), source: "file" };
  }

  async function loadExisting(): Promise<LoadedKey | null> {
    if (envKey !== undefined) {
      const key = parseSecretKey(envKey, "BATON_SECRET_KEY");
      return { key, keyId: keyIdOf(key), source: "env" };
    }
    return readFromFile();
  }

  /**
   * Atomically creates `keyFile` with mode 0600 via a temp file + hard-link (which fails with EEXIST if another
   * process created it first, guaranteeing an existing key file is never overwritten).
   */
  async function createKeyFile(): Promise<LoadedKey> {
    await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
    const key = randomBytes(KEY_BYTES);
    const tmp = `${keyFile}.tmp-${randomBytes(8).toString("hex")}`;
    try {
      const handle = await open(tmp, "wx", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(`${key.toString("base64")}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(tmp, keyFile);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          const existing = await readFromFile();
          if (existing) return existing;
        }
        throw e;
      }
      await unlink(tmp).catch(() => {});
      await syncPath(dirname(keyFile)).catch(() => {});
      return { key, keyId: keyIdOf(key), source: "file" };
    } catch (e) {
      await unlink(tmp).catch(() => {});
      if (e instanceof SecretKeyError) throw e;
      throw new SecretKeyError(`could not create secret key file ${keyFile}`);
    }
  }

  return {
    /** Loads the configured key for reading existing secrets. Never creates a new key. */
    async getForRead(): Promise<LoadedKey> {
      const existing = await loadExisting();
      if (!existing) {
        throw new SecretKeyError(`secret key is missing (${keyFile}); restore it or set BATON_SECRET_KEY to read stored secrets`);
      }
      return existing;
    },

    /** Loads the configured key for writing, or creates `keyFile` only when no encrypted secrets exist yet. */
    async getOrCreateForWrite(hasExistingSecrets: boolean): Promise<LoadedKey> {
      const existing = await loadExisting();
      if (existing) return existing;
      if (hasExistingSecrets) {
        throw new SecretKeyError(
          `secret key is missing (${keyFile}) while encrypted secrets already exist; restore the key or set BATON_SECRET_KEY instead of creating a new one`,
        );
      }
      if (!pendingCreate) {
        pendingCreate = createKeyFile().finally(() => {
          pendingCreate = null;
        });
      }
      return pendingCreate;
    },

    /** Verifies that `loaded.keyId` matches the stored secrets' `keyId`. */
    assertMatches(loaded: LoadedKey, expectedKeyId: string): void {
      if (loaded.keyId !== expectedKeyId) {
        throw new SecretKeyError(
          `the configured secret key (${loaded.source === "env" ? "BATON_SECRET_KEY" : keyFile}) does not match the stored secrets`,
        );
      }
    },
  };
}

export type KeyManager = ReturnType<typeof createKeyManager>;
