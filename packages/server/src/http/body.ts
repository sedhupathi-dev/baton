/**
 * How big a request body may be, and reading it no further than that. Every body the API reads goes through here.
 */
import { ApiError, type RouteName } from "@baton/shared";
import type { Context } from "hono";

/** Signing in, and anything from someone who isn't signed in: a name, a password, a few words. */
export const SMALL_BODY_BYTES = 16 * 1024;
export const BODY_BYTES = 1024 * 1024;
/**
 * `runs.start` carries the automation's `input`, which only the automation's own schema bounds: a run over many items
 * can be large. Everything else fits in `BODY_BYTES` with room to spare (the longest, a secret's value, is 64k
 * characters; `eval` code and pasted hooks are less or about that).
 */
export const RUN_INPUT_BODY_BYTES = 10 * 1024 * 1024;

export function bodyLimit(route: RouteName, signedIn: boolean): number {
  if (!signedIn || route === "session.create" || route === "tokens.create") return SMALL_BODY_BYTES;
  return route === "runs.start" ? RUN_INPUT_BODY_BYTES : BODY_BYTES;
}

const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`);
const tooLarge = (limit: number) => new ApiError("too_large", `the request is too big: at most ${size(limit)} here`);

/**
 * The body as JSON, or undefined when it isn't. Stops at `limit` with `413`: one that says it is bigger isn't read at
 * all, and one that doesn't say its size is counted as it arrives.
 */
export async function readJsonBody(c: Context, limit: number): Promise<unknown> {
  if (Number(c.req.header("content-length") ?? 0) > limit) throw tooLarge(limit);
  const chunks: Uint8Array[] = [];
  let read = 0;
  const reader = c.req.raw.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > limit) {
      void reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
}
