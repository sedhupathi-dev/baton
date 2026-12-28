import { ApiError, ApiErrorBody } from "./errors.ts";
import { type RouteDef, type RouteInput, type RouteName, type RouteOutput, type Routes, routes } from "./routes.ts";

export type ClientOptions = {
  url: string;
  token?: string | undefined;
  fetch?: typeof globalThis.fetch;
  /** Extra headers on every request (the web UI marks its requests with WEB_REQUEST_HEADER). */
  headers?: Record<string, string>;
};

/** Requests signed in by cookie must carry this header; other sites can't add it, so they can't forge requests. */
export const WEB_REQUEST_HEADER = "x-baton-request";
/** Sent as "1" to use the session of a takeover link instead of a sign-in; where no header fits, as the query. */
export const LINK_REQUEST_HEADER = "x-baton-link";
export const LINK_REQUEST_QUERY = "link";

/** Arguments of `call`: the input can be left out when a route needs none. */
type CallArgs<D extends RouteDef> = Partial<RouteInput<D>> extends RouteInput<D> ? [input?: RouteInput<D>] : [input: RouteInput<D>];

export type Client = {
  call<N extends RouteName>(name: N, ...args: CallArgs<Routes[N]>): Promise<RouteOutput<Routes[N]>>;
  /** Fetches a binary file from the server (e.g. `runFileUrl(id, name)`), using the same connection and token. */
  fetchFile(path: string, signal?: AbortSignal): Promise<{ data: Uint8Array; contentType: string }>;
};

/** Replaces `:name` segments with the encoded params. */
export function buildPath(path: string, params: Record<string, unknown> | undefined): string {
  return path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
    const value = params?.[key];
    if (value === undefined) throw new Error(`missing path parameter "${key}" for ${path}`);
    return encodeURIComponent(String(value));
  });
}

/** Typed API client. Every response is checked against its schema, so callers get exactly the declared types. */
export function createClient({ url, token, fetch = globalThis.fetch, headers: extraHeaders = {} }: ClientOptions): Client {
  const base = url.replace(/\/+$/, "");

  async function call<N extends RouteName>(name: N, ...args: CallArgs<Routes[N]>): Promise<RouteOutput<Routes[N]>> {
    const def: RouteDef = routes[name];
    // The input was type-checked at the call site against this route; here it's only read as plain data.
    const input = ((args as unknown[])[0] ?? {}) as { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown };
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(input.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    const headers: Record<string, string> = { accept: "application/json", ...extraHeaders };
    if (token) headers.authorization = `Bearer ${token}`;
    if (input.body !== undefined) headers["content-type"] = "application/json";
    const target = `${base}${buildPath(def.path, input.params)}${qs.size ? `?${qs}` : ""}`;
    let res: Response;
    try {
      res = await fetch(target, { method: def.method, headers, ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}) });
    } catch (e) {
      throw new Error(`could not reach baton at ${base}: ${(e as Error).message}`);
    }
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const parsed = ApiErrorBody.safeParse(json);
      if (parsed.success) throw new ApiError(parsed.data.error, parsed.data.message, parsed.data.details);
      throw new ApiError("internal", `baton answered ${res.status} without a readable error`);
    }
    // Parsed with this route's own response schema, so the value is exactly RouteOutput<Routes[N]> at runtime;
    // TypeScript can't connect the generic lookup to the parse result by itself.
    return routes[name].response.parse(json) as RouteOutput<Routes[N]>;
  }

  async function fetchFile(path: string, signal?: AbortSignal): Promise<{ data: Uint8Array; contentType: string }> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (token) headers.authorization = `Bearer ${token}`;
    const target = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    let res: Response;
    try {
      res = await fetch(target, { method: "GET", headers, ...(signal ? { signal } : {}) });
    } catch (e) {
      throw new Error(`could not reach baton at ${base}: ${(e as Error).message}`);
    }
    if (!res.ok) {
      const json: unknown = await res.json().catch(() => null);
      const parsed = ApiErrorBody.safeParse(json);
      if (parsed.success) throw new ApiError(parsed.data.error, parsed.data.message, parsed.data.details);
      throw new ApiError("internal", `baton answered ${res.status} without a readable error`);
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const data = await res.arrayBuffer().catch((e: unknown) => {
      throw new Error(`the download from baton broke off before the end: try again, and see the server's log (${(e as Error).message})`);
    });
    return { data: new Uint8Array(data), contentType };
  }

  return { call, fetchFile };
}
