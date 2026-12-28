import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

/** `system`: Baton's own (channels' webhook addresses and passwords), never reached by a name someone gives. */
export type SecretScopeKind = "global" | "group" | "profile" | "system";

/** Row identity bound as GCM additional authenticated data so ciphertext cannot be transplanted to another row. */
export type SecretAad = {
  scope: SecretScopeKind;
  scopeId: string;
  name: string;
};

export type EncryptedSecret = {
  nonce: string;
  ciphertext: string;
  tag: string;
};

/** Safe error thrown on encryption/decryption failure: never quotes plaintext, ciphertext, key, or raw crypto details. */
export class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretCryptoError";
  }
}

/** Non-reversible 16-hex-char fingerprint of a 32-byte secret key. */
export function keyIdOf(key: Buffer): string {
  if (key.length !== KEY_BYTES) throw new SecretCryptoError("secret key has an invalid length");
  return createHash("sha256").update("baton-secret-key-id:").update(key).digest("hex").slice(0, 16);
}

/** Canonical AAD binding the encrypted value to its exact scope, scope id and name. */
export function buildAad(aad: SecretAad): Buffer {
  return Buffer.from(JSON.stringify([aad.scope, aad.scopeId, aad.name]), "utf8");
}

/** Encrypts a UTF-8 secret value with AES-256-GCM and a fresh 12-byte random nonce. */
export function encryptSecret(plaintext: string, key: Buffer, aad: SecretAad): EncryptedSecret {
  if (key.length !== KEY_BYTES) throw new SecretCryptoError("secret key has an invalid length");
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(buildAad(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      nonce: nonce.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: tag.toString("base64"),
    };
  } catch {
    throw new SecretCryptoError("could not encrypt secret");
  }
}

/** Decrypts a UTF-8 secret value and verifies its auth tag and bound AAD. */
export function decryptSecret(encrypted: EncryptedSecret, key: Buffer, aad: SecretAad): string {
  if (key.length !== KEY_BYTES) throw new SecretCryptoError("secret key has an invalid length");
  const nonce = Buffer.from(encrypted.nonce, "base64");
  const ciphertext = Buffer.from(encrypted.ciphertext, "base64");
  const tag = Buffer.from(encrypted.tag, "base64");
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretCryptoError("stored secret data is corrupted");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(buildAad(aad));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } catch {
    throw new SecretCryptoError("could not decrypt secret");
  }
}
