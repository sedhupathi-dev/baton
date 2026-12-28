import type { Client } from "@baton/shared";
import { createContext } from "react";
import { api } from "../api.ts";

/**
 * How the live view reaches the server: as the signed-in browser, or through a takeover link's session, which has no
 * other page of baton to go to.
 */
export type LiveAccess = { api: Client; linked: boolean /** May keep control of a solved run. */; keeps: boolean };

export const LiveAccessContext = createContext<LiveAccess>({ api, linked: false, keeps: true });

/** What an address of the live view ends in for a link's session. */
export const linkQuery = (linked: boolean) => (linked ? "?link=1" : "");
