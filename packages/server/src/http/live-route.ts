import { randomUUID } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { Readable } from "node:stream";
import { ApiError, type ApiErrorBody, type LiveMessage, MAX_UPLOAD_BYTES, Name, ViewerMessage } from "@baton/shared";
import type { Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
import type { WebSocket } from "ws";
import { type Actor, asActor } from "../audit/actor.ts";
import type { AuditLog } from "../audit/log.ts";
import type { AuthService } from "../auth/service.ts";
import type { LinksService } from "../links/service.ts";
import type { NewViewer } from "../live/gate.ts";
import type { LiveHub, Watching } from "../live/hub.ts";
import type { Entry } from "../live/reach.ts";
import { actorOf } from "./actor.ts";
import { authorize, type Rights } from "./policy.ts";
import { type Caller, callerOf, requireSameOrigin, rightsOf, sourceOf, userLabel } from "./web-auth.ts";

/**
 * The biggest message a viewer may send: the files for a page's file chooser (base64, so a third bigger than they are)
 * and their names. A paste is far smaller.
 */
export const LIVE_MAX_MESSAGE_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 1024 * 1024;

/** Who asked for each live view, from the auth check to the WebSocket that follows it. */
const viewers = new WeakMap<
  Request,
  { name: string; actor: Actor; secret: string | undefined; link: boolean; rights: Rights; entry: Entry; outside: boolean }
>();

/** What of a browser a caller may see: all of it for admins and developers, anyone else only a run they hold. */
function entryOf(caller: Caller): Entry {
  // A link's session: its one run, whoever signed in for it.
  if (caller.kind === "link") return { kind: "run", user: caller.link.claimUser, run: caller.link.runId };
  const rights = rightsOf(caller);
  if (rights === "admin" || rights === "developer") return { kind: "all" };
  return { kind: "run", user: caller.token?.user?.id ?? "" };
}

/** A link's session reaches only its run's profile. */
function ownProfile(caller: Caller, name: string): void {
  if (caller.kind === "link" && caller.link.profile !== name) throw new ApiError("forbidden", "a takeover link only reaches its own run");
}

/** `GET /api/live/:name?hold=<holderId>` upgrades to the live view's WebSocket (see shared/live.ts). */
export function addLiveRoute(
  app: Hono,
  deps: {
    auth: AuthService;
    links?: Pick<LinksService, "session" | "watch">;
    hub: LiveHub;
    upgradeWebSocket: UpgradeWebSocket<WebSocket>;
    remoteApi: (outside: boolean) => Promise<boolean>;
    audit: Pick<AuditLog, "record" | "attempt">;
    openDownload?: (path: string) => Promise<FileHandle>;
  },
) {
  app.get("/api/live/:name/downloads/:id", async (c) => {
    requireSameOrigin(c);
    const caller = await callerOf(c, deps.auth, deps.remoteApi, deps.links);
    if (!caller) return c.json({ error: "unauthorized", message: "sign in first" } satisfies ApiErrorBody, 401);
    const decision = authorize(rightsOf(caller), "live.download", {});
    if (!decision.allowed) throw new ApiError("forbidden", decision.reason);
    const name = c.req.param("name");
    const id = c.req.param("id");
    if (!Name.safeParse(name).success) throw new ApiError("invalid", "not a profile name");
    ownProfile(caller, name);
    const item = await deps.hub.download?.(name, id, entryOf(caller));
    if (!item) throw new ApiError("not_found", "download not found");
    if (item.state !== "completed") throw new ApiError("conflict", "download is not finished");
    let handle: FileHandle;
    try {
      handle = await (deps.openDownload ?? open)(item.path);
    } catch {
      throw new ApiError("not_found", "this download has been cleaned up");
    }
    let info: Awaited<ReturnType<FileHandle["stat"]>>;
    try {
      info = await handle.stat();
    } catch {
      await handle.close();
      throw new ApiError("not_found", "this download has been cleaned up");
    }
    if (!info.isFile()) {
      await handle.close();
      throw new ApiError("not_found", "this download has been cleaned up");
    }
    try {
      // Without the entry, no file. Its id, not its name: a run's sensitive input can be in the name.
      await asActor(actorOf(c, caller), () => deps.audit.record({ action: "live.download", target: name, data: { download: id } }));
      const ascii = item.filename
        .replace(/[^\x20-\x7e]/g, "_")
        .replace(/["\\]/g, "_")
        .replace(/[\r\n]/g, "_");
      const encoded = encodeURIComponent(item.filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
      c.header("Content-Type", "application/octet-stream");
      c.header("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Length", String(info.size));
      return c.body(Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream);
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
  app.get(
    "/api/live/:name",
    async (c, next) => {
      requireSameOrigin(c);
      const caller = await callerOf(c, deps.auth, deps.remoteApi, deps.links);
      if (!caller) {
        return c.json({ error: "unauthorized", message: "sign in first" } satisfies ApiErrorBody, 401);
      }
      const decision = authorize(rightsOf(caller), "live.connect", {});
      if (!decision.allowed) throw new ApiError("forbidden", decision.reason);
      ownProfile(caller, c.req.param("name"));
      const entry = entryOf(caller);
      // A hold belongs to whoever opened the browser, which someone limited to one run never did.
      if (entry.kind !== "all" && c.req.query("hold") !== undefined) throw new ApiError("forbidden", "you can't use a browser hold");
      const name = caller.kind === "link" ? caller.link.name : (userLabel(caller.token) ?? caller.token?.name ?? "CLI");
      const outside = sourceOf(c).kind === "outside";
      const link = caller.kind === "link";
      viewers.set(c.req.raw, { name, actor: actorOf(c, caller), secret: caller.secret, link, rights: rightsOf(caller), entry, outside });
      if (!Name.safeParse(c.req.param("name")).success) throw new ApiError("invalid", "not a profile name");
      await next();
    },
    deps.upgradeWebSocket((c) => {
      const name = c.req.param("name") ?? "";
      const hold = c.req.query("hold");
      let watching: Watching | null = null;
      let closed = false;
      let unwatch: (() => void) | undefined;
      // Who watched, and who had control of the tabs no run owns, from when to when. (Runs' tabs: run.claim and so on.)
      let actor: Actor | undefined;
      let watchedSince: number | null = null;
      let controlSince: number | null = null;
      const attempt = (action: string, since?: number) => {
        const who = actor;
        if (!who) return;
        const data = since === undefined ? {} : { seconds: Math.round((Date.now() - since) / 1000) };
        void asActor(who, () => deps.audit.attempt({ action, target: name, data }));
      };
      const controls = (has: boolean) => {
        if (has === (controlSince !== null)) return;
        if (has) attempt("live.control");
        else attempt("live.control_end", controlSince as number);
        controlSince = has ? Date.now() : null;
      };
      const leave = () => {
        closed = true;
        unwatch?.();
        watching?.leave();
        watching = null;
        controls(false);
        if (watchedSince !== null) attempt("live.leave", watchedSince);
        watchedSince = null;
      };
      // Input that arrives while the session is still attaching is kept and replayed in order, never dropped.
      const early: ViewerMessage[] = [];
      return {
        async onOpen(_event, ws) {
          const raw = ws.raw;
          const who = viewers.get(c.req.raw);
          const viewer: NewViewer = {
            id: randomUUID(),
            name: who?.name ?? "someone",
            entry: who?.entry ?? { kind: "run", user: "" },
            claims: new Set(),
            controls,
            send: (m: LiveMessage) => ws.send(JSON.stringify(m)),
            sendFrame: (jpeg) =>
              new Promise((resolve) => {
                if (!raw || raw.readyState !== raw.OPEN) return resolve();
                raw.send(jpeg, { binary: true }, () => resolve());
              }),
            close: (reason) => ws.close(1000, reason.slice(0, 120)),
          };
          const secret = who?.secret;
          if (secret !== undefined && who?.link) {
            // The link's session ended (time, the run over, revoked, the setting off): the view goes with it.
            unwatch = deps.links?.watch(secret, () => {
              leave();
              ws.close(1008, "the takeover link's session ended");
            });
          } else if (secret !== undefined) {
            // Signed out, disabled or no longer allowed: the view and its input stop at once.
            unwatch = deps.auth.watch(
              secret,
              // Another role means another reach: the view ends, and the page may open a new one.
              (token) => rightsOf({ kind: "web", token, secret }) === who?.rights,
              () => {
                leave();
                ws.close(1008, "signed out");
              },
              { outside: who?.outside ?? true },
            );
          }
          try {
            actor = who?.actor;
            if (actor) {
              // Before anything is shown: nobody watches without it being recorded.
              await asActor(actor, () => deps.audit.record({ action: "live.watch", target: name }));
              if (closed) return void asActor(actor, () => deps.audit.attempt({ action: "live.leave", target: name }));
              watchedSince = Date.now();
            }
            const w = await deps.hub.join(name, viewer, hold);
            if (closed) {
              w.leave();
              return;
            }
            // Both at once: what arrives from now on goes to the session, which keeps it behind these.
            watching = w;
            await Promise.all(early.splice(0).map((m) => w.handle(m)));
          } catch (e) {
            ws.send(JSON.stringify({ type: "error", message: (e as Error).message } satisfies LiveMessage));
            ws.close(1011, "could not start the live view");
          }
        },
        async onMessage(event) {
          if (closed || typeof event.data !== "string") return;
          let json: unknown;
          try {
            json = JSON.parse(event.data);
          } catch {
            return;
          }
          const parsed = ViewerMessage.safeParse(json);
          if (!parsed.success) return;
          if (watching) await watching.handle(parsed.data);
          else if (early.length < 100) early.push(parsed.data);
        },
        onClose: leave,
      };
    }),
  );
}
