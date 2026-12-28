import type { LicencePublicKey } from "./format.ts";

/**
 * The public keys that licences are checked against. Empty for now, so every key is refused: the licensor makes the real
 * pair on their own machine (`node scripts/licence.mjs make-keys <folder>`) and adds the public half here.
 * The private key never goes into this repo.
 */
export const LICENCE_PUBLIC_KEYS: readonly LicencePublicKey[] = [];
