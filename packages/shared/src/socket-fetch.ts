import { request } from "node:http";
import { Readable } from "node:stream";
import { type Client, createClient } from "./api/client.ts";

/**
 * `fetch` over the server's local Unix socket (the URL's host is ignored). The server answers HTTP on the socket
 * too, so the typed client works unchanged; only the connection differs.
 */
export function socketFetch(socketPath: string): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body === undefined || init.body === null ? undefined : String(init.body);
    if (body !== undefined) headers.set("content-length", String(Buffer.byteLength(body)));
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        { socketPath, path: url.pathname + url.search, method: init?.method ?? "GET", headers: Object.fromEntries(headers) },
        (res) => {
          const out = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const x of v) out.append(k, x);
            else if (v !== undefined) out.set(k, v);
          }
          const status = res.statusCode ?? 500;
          const stream = status === 204 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
          resolve(new Response(stream, { status, headers: out }));
        },
      );
      req.on("error", reject);
      init?.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
}

/** A typed client for the baton server on this machine, through its local socket (with an optional token). */
export function localClient(socketPath: string, token?: string): Client {
  return createClient({ url: "http://baton.local", fetch: socketFetch(socketPath), ...(token ? { token } : {}) });
}
