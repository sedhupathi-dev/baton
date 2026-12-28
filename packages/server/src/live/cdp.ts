import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping.js";

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;
export type CdpMethod = keyof Commands;
export type CdpEvent = keyof Events;

/** A command's parameters: none, required, or optional, as the protocol defines them. */
export type ParamsOf<M extends CdpMethod> = Commands[M]["paramsType"] extends []
  ? undefined
  : Commands[M]["paramsType"] extends [infer P]
    ? P
    : Commands[M]["paramsType"] extends [(infer P)?]
      ? P | undefined
      : never;
export type ResultOf<M extends CdpMethod> = Commands[M]["returnType"];
export type EventParams<E extends CdpEvent> = Events[E] extends [infer P] ? P : undefined;

/** A typed Chrome DevTools Protocol connection. `sessionId` targets one attached page (flat mode). */
export type CdpConnection = {
  send<M extends CdpMethod>(method: M, params: ParamsOf<M>, sessionId?: string): Promise<ResultOf<M>>;
  on<E extends CdpEvent>(event: E, listener: (params: EventParams<E>, sessionId: string | undefined) => void): () => void;
  onClose(listener: () => void): void;
  close(): void;
};

export class CdpError extends Error {
  readonly method: string;
  constructor(method: string, message: string) {
    super(`${method}: ${message}`);
    this.name = "CdpError";
    this.method = method;
  }
}

type Pending = { method: string; sessionId: string | undefined; resolve: (v: unknown) => void; reject: (e: Error) => void };
type Incoming = { id?: number; method?: string; params?: unknown; sessionId?: string; result?: unknown; error?: { message: string } };

/** Opens a CDP connection over the browser's debugging WebSocket (Node's built-in WebSocket). */
export function connectCdp(wsUrl: string): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map<number, Pending>();
    const listeners = new Map<string, Set<(params: unknown, sessionId: string | undefined) => void>>();
    const closeListeners = new Set<() => void>();
    let open = false;

    ws.addEventListener("message", (e) => {
      let msg: Incoming;
      try {
        msg = JSON.parse(String(e.data)) as Incoming;
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new CdpError(p.method, msg.error.message));
        else p.resolve(msg.result);
        return;
      }
      // Chrome never answers what was still on its way to a tab that's gone or detached: nothing may wait for it.
      if (msg.method === "Target.detachedFromTarget") {
        const gone = (msg.params as { sessionId: string }).sessionId;
        for (const [id, p] of pending) {
          if (p.sessionId !== gone) continue;
          pending.delete(id);
          p.reject(new CdpError(p.method, "the tab closed"));
        }
      }
      if (msg.method) for (const l of listeners.get(msg.method) ?? []) l(msg.params, msg.sessionId);
    });
    ws.addEventListener("close", () => {
      for (const p of pending.values()) p.reject(new CdpError(p.method, "the browser connection closed"));
      pending.clear();
      if (!open) reject(new Error(`could not connect to the browser at ${wsUrl}`));
      for (const l of closeListeners) l();
    });
    ws.addEventListener("open", () => {
      open = true;
      const connection: CdpConnection = {
        send(method, params, sessionId) {
          const id = nextId++;
          return new Promise((res, rej) => {
            // Each id is answered with the result of exactly this method, so the stored resolver is typed by it.
            pending.set(id, { method, sessionId, resolve: res as (v: unknown) => void, reject: rej });
            ws.send(JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}), ...(sessionId ? { sessionId } : {}) }));
          });
        },
        on(event, listener) {
          const set = listeners.get(event) ?? new Set();
          // Events of this name always carry these params; the map just can't keep the pairing per key.
          const l = listener as (params: unknown, sessionId: string | undefined) => void;
          set.add(l);
          listeners.set(event, set);
          return () => set.delete(l);
        },
        onClose: (l) => void closeListeners.add(l),
        close: () => ws.close(),
      };
      resolve(connection);
    });
  });
}

/** The browser's WebSocket URL from its debugging port. */
export async function browserWsUrl(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) });
  const url = ((await res.json()) as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl;
  if (typeof url !== "string") throw new Error(`the browser on port ${port} gave no WebSocket address`);
  return url;
}
