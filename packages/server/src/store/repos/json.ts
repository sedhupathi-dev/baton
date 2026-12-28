import type { z } from "zod";

/** Reads a JSON column through its schema, so a bad value fails loudly here instead of spreading. */
export function readJson<S extends z.ZodType>(schema: S, text: string, what: string): z.output<S> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`stored ${what} is not valid JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`stored ${what} doesn't match its schema: ${parsed.error.message}`);
  return parsed.data;
}

export const writeJson = (value: unknown) => JSON.stringify(value);
