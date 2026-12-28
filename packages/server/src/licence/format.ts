import { createPublicKey, verify } from "node:crypto";
import { LicencePayload } from "@baton/shared";

/** A licence key is one line: `BATON1.<payload>.<signature>`, both base64url, signed with Ed25519. */
export const LICENCE_PREFIX = "BATON1";
export const MAX_KEY_BYTES = 4096;
const SIGNATURE_BYTES = 64;

/** A public key that licence keys are checked against, as SPKI PEM. */
export type LicencePublicKey = { keyId: string; publicKey: string };

/** `reason` says what's wrong without quoting the key or any part of it. */
export type ParsedLicence = { ok: true; payload: LicencePayload } | { ok: false; reason: string };

const refuse = (reason: string): ParsedLicence => ({ ok: false, reason });

/** The bytes of canonical base64url text, else null (so no two texts stand for the same bytes). */
function decode(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64url");
  return text.length > 0 && bytes.toString("base64url") === text ? bytes : null;
}

/** Checks a key's form and signature, then reads its contents. Time plays no part here. */
export function parseLicenceKey(text: string, publicKeys: readonly LicencePublicKey[]): ParsedLicence {
  const key = text.trim();
  if (Buffer.byteLength(key) > MAX_KEY_BYTES) return refuse("the key is too long (at most 4 KB)");
  const [prefix = "", payload = "", signature = "", ...more] = key.split(".");
  if (prefix !== LICENCE_PREFIX) {
    return refuse(
      /^BATON\d+$/.test(prefix) ? "the key is of another version, which this Baton can't read" : "this isn't a Baton licence key",
    );
  }
  const body = decode(payload);
  const signed = decode(signature);
  if (more.length > 0 || !body || signed?.length !== SIGNATURE_BYTES) {
    return refuse("the key is incomplete or was changed: copy the whole line");
  }
  if (publicKeys.length === 0) return refuse("this version of Baton has no public key to check licences with");

  // The signature comes first, over the received text: nothing inside is read unless it holds.
  const bytes = Buffer.from(`${prefix}.${payload}`);
  const signers = publicKeys.filter((k) => verify(null, bytes, createPublicKey(k.publicKey), signed));
  if (signers.length === 0) {
    return refuse("the signature doesn't match: the key was changed, or signed with a key this version of Baton doesn't know");
  }

  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return refuse("the key's contents aren't readable");
  }
  const parsed = LicencePayload.safeParse(json);
  if (!parsed.success) {
    // Only names of our own fields: an unknown field's name would be a part of the key.
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".")).filter(Boolean))];
    return refuse(
      `the key's contents aren't what this version of Baton expects${fields.length ? ` (${fields.join(", ")})` : " (unknown fields)"}`,
    );
  }
  if (!signers.some((k) => k.keyId === parsed.data.keyId)) return refuse("the key names a key id that this version of Baton doesn't know");
  return { ok: true, payload: parsed.data };
}
