import { generateKeyPairSync, sign } from "node:crypto";
import type { LicencePayload } from "@baton/shared";
import type { LicencePublicKey } from "../licence/format.ts";

/** A key pair made for one test run, and licence keys signed with it. */
export function testLicenceKeys(keyId = "test-key") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeys: LicencePublicKey[] = [{ keyId, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() }];
  /** Signs any payload text, so tests can make keys whose contents are wrong. */
  const signText = (text: string) => {
    const head = `BATON1.${Buffer.from(text).toString("base64url")}`;
    return `${head}.${sign(null, Buffer.from(head), privateKey).toString("base64url")}`;
  };
  const payload = (overrides: Partial<LicencePayload> = {}): LicencePayload => ({
    id: "lic_1",
    keyId,
    holder: "Example Team",
    plan: "team",
    seats: 5,
    issuedAt: "2026-11-01T00:00:00.000Z",
    expiresAt: "2027-11-01T00:00:00.000Z",
    graceDays: 14,
    ...overrides,
  });
  const licence = (overrides: Partial<LicencePayload> = {}) => signText(JSON.stringify(payload(overrides)));
  return { publicKeys, signText, payload, licence };
}
