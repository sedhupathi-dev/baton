import type { LicencePayload } from "@baton/shared";
import type { LicencePublicKey } from "../licence/format.ts";
/** A key pair made for one test run, and licence keys signed with it. */
export declare function testLicenceKeys(keyId?: string): {
  publicKeys: LicencePublicKey[];
  signText: (text: string) => string;
  payload: (overrides?: Partial<LicencePayload>) => LicencePayload;
  licence: (overrides?: Partial<LicencePayload>) => string;
};
