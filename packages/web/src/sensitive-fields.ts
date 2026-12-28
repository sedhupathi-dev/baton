/** The text inputs an automation marks with `sensitive()`, so the form can ask for them in password fields. */

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** A schema with what it refers to and every branch of its unions. */
function expand(schema: unknown, root: unknown, found = new Set<Schema>()): Schema[] {
  if (isObject(schema) && !found.has(schema)) {
    found.add(schema);
    if (typeof schema.$ref === "string" && schema.$ref.startsWith("#")) {
      let target = root;
      for (const part of schema.$ref.slice(2).split("/").filter(Boolean)) target = isObject(target) ? target[part] : undefined;
      expand(target, root, found);
    }
    for (const key of ["anyOf", "oneOf", "allOf"]) for (const branch of (schema[key] as unknown[]) ?? []) expand(branch, root, found);
  }
  return [...found];
}

/**
 * The paths of marked texts reached through object fields. Ones inside lists, records or a marked object have no
 * field of their own; they're typed into the JSON, and encrypted all the same.
 */
export function sensitiveTexts(inputSchema: unknown): string[][] {
  const found = new Map<string, string[]>();
  const visit = (schema: unknown, path: string[], above: Set<Schema>): void => {
    const all = expand(schema, inputSchema);
    if (all.some((s) => s.sensitive === true)) {
      if (path.length > 0 && all.some((s) => s.type === "string")) found.set(JSON.stringify(path), path);
      return;
    }
    for (const s of all) {
      if (above.has(s) || !isObject(s.properties)) continue;
      for (const [name, child] of Object.entries(s.properties)) visit(child, [...path, name], new Set([...above, s]));
    }
  };
  visit(inputSchema, [], new Set());
  return [...found.values()];
}

/** `input` with each filled-in text at its path; an empty field leaves the input as it is. */
export function withTexts(input: unknown, texts: [path: string[], value: string][]): unknown {
  return texts.reduce((result, [path, value]) => (value === "" ? result : put(result, path, value)), input);
}

function put(into: unknown, [name, ...rest]: string[], value: string): unknown {
  if (name === undefined) return value;
  if (into !== undefined && !isObject(into)) return into;
  const object = into ?? {};
  const before = Object.hasOwn(object, name) ? object[name] : undefined;
  return Object.fromEntries([...Object.entries(object), [name, put(before, rest, value)]]);
}
