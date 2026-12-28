/** Who a request is from, as the audit log names it. */
import type { Context } from "hono";
import type { Actor } from "../audit/actor.ts";
import { type Caller, sourceOf, transportOf } from "./web-auth.ts";

export function actorOf(c: Context, caller: Caller | null): Actor {
  const source = sourceOf(c);
  const token = caller?.token;
  // The local socket has no address worth keeping.
  const address = source.kind === "socket" ? null : source.address;
  if (caller?.kind === "link") return { user: caller.link.user?.name ?? null, via: `link:${caller.link.linkId}`, address };
  let via: string;
  if (!caller) via = transportOf(c) === "local" ? "cli" : "web";
  else if (!token) via = "cli";
  else via = token.kind === "session" ? "web" : `token:${token.name}`;
  return { user: token?.user?.name ?? null, via, address };
}
