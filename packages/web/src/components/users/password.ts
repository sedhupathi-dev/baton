/** Letters and digits that can't be mistaken for one another when read out or typed. */
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 20;

/** A random password, made in the browser. `getRandomValues` also works over plain http. */
export function makePassword(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  // Bytes past the last full round of the alphabet would favour its first letters: draw again.
  const limit = 256 - (256 % ALPHABET.length);
  let out = "";
  while (out.length < LENGTH) {
    for (const byte of random(new Uint8Array(LENGTH))) {
      if (byte < limit && out.length < LENGTH) out += ALPHABET.charAt(byte % ALPHABET.length);
    }
  }
  return out;
}
