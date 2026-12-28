#!/usr/bin/env node
/**
 * Makes licence keys. For the licensor's own machine only; it isn't part of the published package.
 *
 *   node scripts/licence.mjs make-keys <folder>
 *   node scripts/licence.mjs sign --key <private key file> --holder <name> --seats <n> --days <n> [--grace <days>]
 *
 * Keep the private key outside this repo, and back it up.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseLicenceKey } from "../packages/server/src/licence/format.ts";

const USAGE = `usage: node scripts/licence.mjs make-keys <folder>
       node scripts/licence.mjs sign --key <private key file> --holder <name> --seats <n> --days <n> [--grace <days, default 14>]`;

const publicPem = (publicKey) => publicKey.export({ type: "spki", format: "pem" });
/** The id is worked out from the public key, so signing needs only the private key file. */
const keyIdOf = (publicKey) =>
  createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("hex")
    .slice(0, 16);

async function makeKeys(folder) {
  const privateFile = join(folder, "licence-private.pem");
  const publicFile = join(folder, "licence-public.pem");
  const existing = [privateFile, publicFile].filter((f) => existsSync(f));
  if (existing.length > 0) throw new Error(`not overwriting ${existing.join(" and ")}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // "wx" fails rather than overwrite.
  await writeFile(privateFile, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  await writeFile(publicFile, publicPem(publicKey), { flag: "wx" });
  console.log(`private key: ${privateFile} (keep it safe and out of the repo)`);
  console.log(`public key:  ${publicFile}`);
  console.log("\nAdd this to packages/server/src/licence/public-keys.ts:");
  console.log(`  { keyId: "${keyIdOf(publicKey)}", publicKey: ${JSON.stringify(publicPem(publicKey))} },`);
}

function wholeNumber(value, name, min) {
  const n = Number(value);
  if (value === undefined || !/^\d+$/.test(value) || n < min) throw new Error(`--${name} must be a whole number, ${min} or more`);
  return n;
}

async function signKey({ key, holder, seats, days, grace = "14" }) {
  if (!key || !holder) throw new Error(USAGE);
  const privateKey = createPrivateKey(await readFile(key, "utf8"));
  const publicKey = createPublicKey(privateKey);
  const keyId = keyIdOf(publicKey);
  const issued = new Date();
  const payload = {
    id: randomUUID(),
    keyId,
    holder,
    plan: "team",
    seats: wholeNumber(seats, "seats", 1),
    issuedAt: issued.toISOString(),
    expiresAt: new Date(issued.getTime() + wholeNumber(days, "days", 1) * 24 * 60 * 60 * 1000).toISOString(),
    graceDays: wholeNumber(grace, "grace", 0),
  };
  const head = `BATON1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const licence = `${head}.${sign(null, Buffer.from(head), privateKey).toString("base64url")}`;
  // The server's own check, so a key it would refuse is never handed out.
  const checked = parseLicenceKey(licence, [{ keyId, publicKey: publicPem(publicKey) }]);
  if (!checked.ok) throw new Error(checked.reason);
  console.log(licence);
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: "string" },
      holder: { type: "string" },
      seats: { type: "string" },
      days: { type: "string" },
      grace: { type: "string" },
    },
  });
  const [command, folder, ...more] = positionals;
  if (command === "make-keys" && folder && more.length === 0) await makeKeys(folder);
  else if (command === "sign" && folder === undefined) await signKey(values);
  else throw new Error(USAGE);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
