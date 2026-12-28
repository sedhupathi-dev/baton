import { decryptSecret, encryptSecret, keyIdOf, type SecretAad, SecretCryptoError } from "./crypto.ts";

/**
 * The `sensitive()` parts of a run's input, encrypted before the run is stored. No I/O: the caller brings the key.
 * Anything unclear (which branch of a union applies, a value of another shape than the schema's, a field the schema
 * doesn't name next to marked ones) is encrypted rather than left readable.
 */

export type InputPath = (string | number)[];

/** What `detail()` shows in place of a sealed value. */
export const HIDDEN = "[sensitive]";

export type Sealed = { $baton: "sealed"; keyId: string; data: string };

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSealed = (v: unknown): v is Sealed => isObject(v) && v.$baton === "sealed";
const COMBINERS = ["anyOf", "oneOf", "allOf"] as const;

function resolve(ref: unknown, root: unknown): unknown {
  if (typeof ref !== "string" || (ref !== "#" && !ref.startsWith("#/"))) throw new SecretCryptoError("the input schema can't be read");
  let found = root;
  for (const part of ref.slice(2).split("/").filter(Boolean)) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof found !== "object" || found === null || !Object.hasOwn(found, key))
      throw new SecretCryptoError("the input schema can't be read");
    found = (found as Schema)[key];
  }
  return found;
}

/** Every schema that may apply to one value: these, what they refer to, and all branches of their unions. */
function expand(schemas: unknown[], root: unknown): Schema[] {
  const found = new Set<Schema>();
  const visit = (s: unknown): void => {
    if (s === true) s = {};
    if (!isObject(s) || found.has(s)) return;
    found.add(s);
    if (s.$ref !== undefined) visit(resolve(s.$ref, root));
    for (const key of COMBINERS) for (const branch of (s[key] as unknown[] | undefined) ?? []) visit(branch);
  };
  for (const s of schemas) visit(s);
  return [...found];
}

/** The schemas of an array's elements or an object's fields. */
function childrenOf(s: Schema): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [name, child] of Object.entries((s.properties as Schema | undefined) ?? {})) out.push([name, child]);
  for (const child of Object.values((s.patternProperties as Schema | undefined) ?? {})) out.push(["*", child]);
  if (isObject(s.additionalProperties)) out.push(["*", s.additionalProperties]);
  if (Array.isArray(s.prefixItems)) s.prefixItems.forEach((child, i) => void out.push([String(i), child]));
  if (Array.isArray(s.items)) s.items.forEach((child, i) => void out.push([String(i), child]));
  else if (s.items !== undefined) out.push(["*", s.items]);
  if (s.additionalItems !== undefined) out.push(["*", s.additionalItems]);
  return out;
}

function marksWithin(schemas: Schema[], root: unknown, seen = new Set<Schema>()): boolean {
  return schemas.some((s) => {
    if (seen.has(s)) return false;
    seen.add(s);
    return s.sensitive === true || childrenOf(s).some(([, child]) => marksWithin(expand([child], root), root, seen));
  });
}

/** Where the schema marks values, `*` for any element or field name. A schema that refers to itself is followed once. */
export function sensitivePaths(schema: unknown): string[][] {
  const found = new Map<string, string[]>();
  const visit = (s: unknown, path: string[], above: Set<Schema>): void => {
    const all = expand([s], schema);
    if (all.some((x) => x.sensitive === true)) {
      found.set(JSON.stringify(path), path);
      return;
    }
    for (const x of all) {
      if (above.has(x)) continue;
      const next = new Set([...above, x]);
      for (const [name, child] of childrenOf(x)) visit(child, [...path, name], next);
    }
  };
  visit(schema, [], new Set());
  return [...found.values()];
}

/** A schema that says what a value is itself (not one that only points to others). */
const isLeaf = (s: Schema) => s.$ref === undefined && COMBINERS.every((key) => s[key] === undefined);
const isOpen = (s: Schema) => s.type === undefined && s.const === undefined && s.enum === undefined;
const hasType = (s: Schema, type: string) => (Array.isArray(s.type) ? s.type.includes(type) : s.type === type);

function takes(s: Schema, value: unknown): boolean {
  if (!isLeaf(s)) return false;
  if (s.const !== undefined) return typeof s.const === typeof value;
  if (Array.isArray(s.enum)) return s.enum.some((e) => typeof e === typeof value);
  if (s.type === undefined) return true;
  if (typeof value === "number") return hasType(s, "number") || hasType(s, "integer");
  return hasType(s, typeof value);
}
const takesArray = (s: Schema) => hasType(s, "array") || s.items !== undefined || s.prefixItems !== undefined || (isLeaf(s) && isOpen(s));
const takesObject = (s: Schema) =>
  hasType(s, "object") ||
  s.properties !== undefined ||
  s.additionalProperties !== undefined ||
  s.patternProperties !== undefined ||
  (isLeaf(s) && isOpen(s));

function elementSchemas(s: Schema, i: number): unknown[] {
  if (Array.isArray(s.prefixItems)) return [i < s.prefixItems.length ? s.prefixItems[i] : s.items];
  if (Array.isArray(s.items)) return [i < s.items.length ? s.items[i] : s.additionalItems];
  return [s.items];
}

/**
 * The schemas for one field, and whether any of them names it. A catch-all for other fields (`z.looseObject`,
 * `.catchall`) doesn't, if it says nothing about them or the object has marked fields of its own: a misspelled
 * one of those would pass it. One that has marks itself (a record of sensitive values) does.
 */
function fieldSchemas(all: Schema[], name: string, root: unknown): { schemas: unknown[]; known: boolean } {
  const marks = (s: unknown) => marksWithin(expand([s], root), root);
  const markedFields = all.some((s) =>
    [s.properties, s.patternProperties].some((fields) => Object.values((fields as Schema | undefined) ?? {}).some(marks)),
  );
  const schemas: unknown[] = [];
  let known = false;
  for (const s of all) {
    const properties = (s.properties as Schema | undefined) ?? {};
    const matching = Object.entries((s.patternProperties as Schema | undefined) ?? {}).filter(([p]) => new RegExp(p).test(name));
    if (Object.hasOwn(properties, name)) schemas.push(properties[name]);
    for (const [, child] of matching) schemas.push(child);
    if (Object.hasOwn(properties, name) || matching.length > 0) known = true;
    else if (isObject(s.additionalProperties)) {
      const other = s.additionalProperties;
      schemas.push(other);
      const saysNothing = isLeaf(other) && isOpen(other) && childrenOf(other).length === 0;
      if (marks(other) || (!saysNothing && !markedFields)) known = true;
    }
  }
  return { schemas, known };
}

const aadFor = (runId: string, path: InputPath): SecretAad => ({
  scope: "global",
  // No stored secret has such a scope id, so neither can be read as the other.
  scopeId: `run-input:${runId}`,
  name: JSON.stringify(path),
});

/** Whether the value has an object with `"$baton"`, which only baton itself may write. */
export function usesReservedKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (!Array.isArray(value) && Object.hasOwn(value, "$baton")) return true;
  return Object.values(value).some(usesReservedKey);
}

/**
 * `input` with every marked value encrypted, bound to the run and its place. `also`: places to encrypt whatever the
 * schema says (what was sealed in the run the input comes from).
 */
export function sealInput(input: unknown, schema: unknown, key: Buffer, runId: string, also: readonly InputPath[] = []): unknown {
  const keyId = keyIdOf(key);
  const forced = new Set(also.map((p) => JSON.stringify(p)));
  const seal = (value: unknown, path: InputPath): Sealed => {
    const e = encryptSecret(JSON.stringify(value), key, aadFor(runId, path));
    return { $baton: "sealed", keyId, data: `${e.nonce}.${e.tag}.${e.ciphertext}` };
  };
  const forcedBelow = (path: InputPath) => also.some((p) => p.length > path.length && path.every((part, i) => p[i] === part));
  const walk = (value: unknown, schemas: unknown[], path: InputPath): unknown => {
    if (value === undefined) return value;
    if (forced.has(JSON.stringify(path))) return seal(value, path);
    const all = expand(schemas, schema);
    if (all.some((s) => s.sensitive === true)) return seal(value, path);
    const marked = marksWithin(all, schema);
    if (value === null || (!marked && !forcedBelow(path))) return value;
    if (Array.isArray(value)) {
      const arrays = all.filter(takesArray);
      if (marked && arrays.length === 0) return seal(value, path);
      return value.map((v, i) => {
        const children = arrays.flatMap((s) => elementSchemas(s, i)).filter((child) => child !== undefined && child !== false);
        // An element the schema has no place for (past the end of a tuple).
        if (marked && children.length === 0 && v !== null) return seal(v, [...path, i]);
        return walk(v, children, [...path, i]);
      });
    }
    if (isObject(value)) {
      const objects = all.filter(takesObject);
      if (marked && objects.length === 0) return seal(value, path);
      return Object.fromEntries(
        Object.entries(value).map(([name, v]) => {
          const field = fieldSchemas(objects, name, schema);
          // A field the schema doesn't name, next to marked ones: a typo could hold the value meant to be hidden.
          if (marked && !field.known && v !== undefined && v !== null) return [name, seal(v, [...path, name])];
          return [name, walk(v, field.schemas, [...path, name])];
        }),
      );
    }
    return marked && !all.some((s) => takes(s, value)) ? seal(value, path) : value;
  };
  return walk(input, [schema], []);
}

/** `stored` with each sealed value replaced by what `open` gives for it and its place. */
function mapSealed(stored: unknown, open: (sealed: Sealed, path: InputPath) => unknown, path: InputPath = []): unknown {
  if (isSealed(stored)) return open(stored, path);
  if (Array.isArray(stored)) return stored.map((v, i) => mapSealed(v, open, [...path, i]));
  if (!isObject(stored)) return stored;
  return Object.fromEntries(Object.entries(stored).map(([name, v]) => [name, mapSealed(v, open, [...path, name])]));
}

/** Where `stored` has sealed values. */
export function sealedPaths(stored: unknown): InputPath[] {
  const paths: InputPath[] = [];
  mapSealed(stored, (_, path) => void paths.push(path));
  return paths;
}

/** What people and agents get to see. */
export const hideSealed = (stored: unknown): unknown => mapSealed(stored, () => HIDDEN);

function unseal(sealed: Sealed, key: Buffer, runId: string, path: InputPath): unknown {
  if (sealed.keyId !== keyIdOf(key))
    throw new SecretCryptoError("the input was encrypted with another secret key; restore that key to use it");
  const [nonce = "", tag = "", ciphertext = ""] = String(sealed.data).split(".");
  try {
    return JSON.parse(decryptSecret({ nonce, tag, ciphertext }, key, aadFor(runId, path)));
  } catch {
    throw new SecretCryptoError("a sensitive value of the input can't be decrypted");
  }
}

/** The input as the script gets it. Throws when any part can't be decrypted. */
export function openInput(stored: unknown, key: Buffer, runId: string): unknown {
  return mapSealed(stored, (sealed, path) => unseal(sealed, key, runId, path));
}

/** The texts and numbers inside the sealed parts, for the run's masker. */
export function openedValues(stored: unknown, key: Buffer, runId: string): string[] {
  const values = new Set<string>();
  const collect = (v: unknown): void => {
    if (typeof v === "string") values.add(v);
    else if (typeof v === "number") values.add(String(v));
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(collect);
  };
  mapSealed(stored, (sealed, path) => collect(unseal(sealed, key, runId, path)));
  return [...values];
}
