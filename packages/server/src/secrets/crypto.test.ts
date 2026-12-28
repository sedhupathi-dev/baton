import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, KEY_BYTES, keyIdOf, SecretCryptoError } from "./crypto.ts";

const key = randomBytes(KEY_BYTES);
const otherKey = randomBytes(KEY_BYTES);
const aad = { scope: "profile" as const, scopeId: "p1", name: "login-pass" };

function flipFirstByte(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  return buf.toString("base64");
}

describe("secrets crypto", () => {
  it("round-trips UTF-8 values including unicode and punctuation", () => {
    const secret = "s3cr3t!p@ss—日本語🔑";
    const enc = encryptSecret(secret, key, aad);
    expect(Buffer.from(enc.nonce, "base64")).toHaveLength(12);
    expect(Buffer.from(enc.tag, "base64")).toHaveLength(16);
    expect(decryptSecret(enc, key, aad)).toBe(secret);
  });

  it("produces different nonces and ciphertexts on two writes of the same value", () => {
    const a = encryptSecret("same-password", key, aad);
    const b = encryptSecret("same-password", key, aad);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.tag).not.toBe(b.tag);
  });

  it("fails when ciphertext, nonce, tag, key, name, scope, or scopeId is changed", () => {
    const enc = encryptSecret("top-secret-val", key, aad);

    expect(() => decryptSecret({ ...enc, ciphertext: flipFirstByte(enc.ciphertext) }, key, aad)).toThrow(SecretCryptoError);
    expect(() => decryptSecret({ ...enc, nonce: flipFirstByte(enc.nonce) }, key, aad)).toThrow(SecretCryptoError);
    expect(() => decryptSecret({ ...enc, tag: flipFirstByte(enc.tag) }, key, aad)).toThrow(SecretCryptoError);
    expect(() => decryptSecret(enc, otherKey, aad)).toThrow(SecretCryptoError);
    expect(() => decryptSecret(enc, key, { ...aad, name: "other-name" })).toThrow(SecretCryptoError);
    expect(() => decryptSecret(enc, key, { ...aad, scope: "group" })).toThrow(SecretCryptoError);
    expect(() => decryptSecret(enc, key, { ...aad, scopeId: "p2" })).toThrow(SecretCryptoError);
  });

  it("never includes plaintext or key material in errors", () => {
    const secret = "NEVER_LEAK_THIS_VALUE";
    const enc = encryptSecret(secret, key, aad);
    try {
      decryptSecret(enc, otherKey, aad);
      expect.unreachable("should have thrown");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(secret);
      expect(msg).not.toContain(key.toString("base64"));
      expect(msg).not.toContain(otherKey.toString("base64"));
    }
    expect(() => encryptSecret(secret, Buffer.alloc(16), aad)).toThrow(SecretCryptoError);
    expect(() => decryptSecret({ ...enc, nonce: "short" }, key, aad)).toThrow(SecretCryptoError);
  });

  it("derives a stable, non-reversible 16-char key id", () => {
    const id1 = keyIdOf(key);
    const id2 = keyIdOf(key);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{16}$/);
    expect(id1).not.toBe(keyIdOf(otherKey));
    expect(() => keyIdOf(Buffer.alloc(10))).toThrow(SecretCryptoError);
  });
});
