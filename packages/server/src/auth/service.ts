import { randomUUID } from "node:crypto";
import {
  ApiError,
  DEFAULT_SETTINGS,
  MAX_PASSWORD_LENGTH,
  type Token,
  type TokenCreated,
  type TokenScope,
  type UserRole,
} from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import type { Clock } from "../clock.ts";
import type { LicenceService } from "../licence/service.ts";
import type { Repos, TokenKind, TokenRecord, UserRecord } from "../store/repos/index.ts";
import type { TokenFilter } from "../store/repos/tokens.ts";
import { WrongPassword } from "./limits.ts";
import { hashPassword, newToken, tokenHash, verifyPassword } from "./secrets.ts";
import { type SessionLimits, sessionEnded } from "./sessions.ts";

export const MIN_PASSWORD_LENGTH = 8;

/** The user `baton init` sets the password of. */
export const OWNER_NAME = "admin";

const LICENCE_ENDED = "the team licence has ended: only admins can sign in";
const NO_PASSWORD = "baton has no admin password yet; run `baton init` on the server machine";
const WRONG = "wrong name or password";

/** Checked against when there is no such user, so that it takes as long as a wrong password. */
const DUMMY_HASH = `scrypt$${2 ** 15}$8$1$${Buffer.alloc(16).toString("base64url")}$${Buffer.alloc(32).toString("base64url")}`;

/** A token that was accepted, and whose it is. `user` is null for the baton machine owner's own tokens. */
export type Identity = Token & { kind: TokenKind; user: { id: string; name: string; role: UserRole } | null };

export async function newPasswordHash(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) throw new ApiError("invalid", `the password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  if (password.length > MAX_PASSWORD_LENGTH)
    throw new ApiError("invalid", `the password can have at most ${MAX_PASSWORD_LENGTH} characters`);
  return hashPassword(password);
}

export function authService(
  repos: Pick<Repos, "users" | "tokens">,
  clock: Clock,
  licence: Pick<LicenceService, "has">,
  audit: Pick<AuditLog, "change" | "attempt">,
  sessionLimits: () => Promise<SessionLimits> = async () => ({
    idleDays: DEFAULT_SETTINGS.sessionIdleDays,
    maxDays: DEFAULT_SETTINGS.sessionMaxDays,
  }),
) {
  const hasEnded = async (record: TokenRecord, outside: boolean) =>
    record.kind === "session" && sessionEnded(record, await sessionLimits(), { outside, now: clock.now() });
  const publicToken = (t: TokenRecord): Token => ({
    id: t.id,
    name: t.name,
    scope: t.scope,
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt,
  });

  /** Why a user may not use baton at all, apart from being disabled. */
  const shutOut = (user: UserRecord) => (user.role !== "admin" && !licence.has("team") ? LICENCE_ENDED : null);

  /** What a bearer value stands for now: someone, a reason they're kept out, or nothing. */
  async function identify(bearer: string, outside = false): Promise<{ identity: Identity } | { refused: string } | null> {
    const record = await repos.tokens.byHash(tokenHash(bearer));
    if (!record || (await hasEnded(record, outside))) return null;
    if (record.userId === null) return { identity: { ...publicToken(record), kind: record.kind, user: null } };
    const user = await repos.users.byId(record.userId);
    if (!user || user.disabledAt !== null) return null;
    const refused = shutOut(user);
    if (refused) return { refused };
    return { identity: { ...publicToken(record), kind: record.kind, user: { id: user.id, name: user.name, role: user.role } } };
  }

  type Watch = { bearer: string; allowed: (identity: Identity) => boolean; cut: () => void; outside: boolean };
  const watched = new Set<Watch>();
  /** Removes sessions that have ended, and cuts every watched connection whose token no longer allows it. */
  async function recheck() {
    for (const session of await repos.tokens.list({ kind: "session" }))
      if (await hasEnded(session, false)) await repos.tokens.delete(session.id);
    for (const watch of [...watched]) {
      const found = await identify(watch.bearer, watch.outside);
      if (found && "identity" in found && watch.allowed(found.identity)) continue;
      if (watched.delete(watch)) watch.cut();
    }
  }

  /** A new token and what to store of it. The token itself is only ever in the answer. */
  function newRecord(name: string, scope: TokenScope, userId: string | null, kind: TokenKind) {
    const token = newToken();
    const record = { id: randomUUID(), name, hash: tokenHash(token), scope, createdAt: clock.now().toISOString(), userId, kind };
    return { record, created: { ...publicToken({ ...record, lastUsedAt: null, sessionSince: null }), token } };
  }

  /** The user behind a name and password. Without a name it means `admin`, while that's the only user. */
  async function signIn(name: string | undefined, password: string): Promise<UserRecord> {
    const all = await repos.users.list();
    if (all.length === 0) throw new ApiError("forbidden", NO_PASSWORD);
    if (name === undefined && !(all.length === 1 && all[0]?.name === OWNER_NAME))
      throw new ApiError("invalid", "sign in with your name", { needsName: true });
    const user = await repos.users.byName(name ?? OWNER_NAME);
    const right = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !right || user.disabledAt !== null) throw new WrongPassword("unauthorized", WRONG);
    const refused = shutOut(user);
    if (refused) throw new ApiError("forbidden", refused);
    return user;
  }

  return {
    signIn,
    recheck,
    /**
     * For a connection that stays open (the live view): `cut` is called once its token is revoked, its user disabled
     * or deleted, or `allowed` says no. Returns how to stop watching.
     */
    watch(bearer: string, allowed: (identity: Identity) => boolean, cut: () => void, { outside = false } = {}): () => void {
      const watch = { bearer, allowed, cut, outside };
      watched.add(watch);
      // It may have changed between the request being accepted and now. If it can't be read (the server is stopping),
      // the next recheck, which reports that, sees to it.
      recheck().catch(() => {});
      return () => void watched.delete(watch);
    },
    async hasPassword() {
      return (await repos.users.list()).length > 0;
    },
    /** For the machine's owner (`baton init`): the user `admin` can sign in with this password afterwards. */
    async setPassword(password: string) {
      const passwordHash = await newPasswordHash(password);
      await audit.change(async ({ users }, record) => {
        await record({ action: "user.password", target: OWNER_NAME, data: { setOnTheServer: true } });
        const user = await users.byName(OWNER_NAME);
        if (user) await users.update({ ...user, passwordHash, role: "admin", disabledAt: null });
        else {
          const createdAt = clock.now().toISOString();
          await users.insert({ id: randomUUID(), name: OWNER_NAME, passwordHash, role: "admin", createdAt, disabledAt: null });
        }
      });
    },
    /** The token behind an `Authorization: Bearer` value, or null. Records when it was last used. */
    async check(bearer: string | undefined, { outside = false } = {}): Promise<Identity | null> {
      if (!bearer) return null;
      const found = await identify(bearer, outside);
      if (!found || !("identity" in found)) return null;
      const now = clock.now().toISOString();
      await repos.tokens.touch(found.identity.id, now);
      return { ...found.identity, lastUsedAt: now };
    },
    /** What to tell someone whose token `check` refused, when there's more to say than that it's invalid. */
    async whyRefused(bearer: string): Promise<string | null> {
      const found = await identify(bearer);
      return found && "refused" in found ? found.refused : null;
    },
    /**
     * A token for whoever knows a password. Checking it is slow, and the user may be changed meanwhile (a new
     * password, another role, disabled, deleted), which must not leave behind a token made with what no longer holds.
     * So the user is read again in the same transaction that stores the token.
     */
    async signInAndCreate(
      name: string | undefined,
      password: string,
      token: { name: string; scope?: TokenScope; kind: TokenKind },
    ): Promise<TokenCreated> {
      const checked = await signIn(name, password);
      return audit.change(async ({ users, tokens }, add) => {
        const user = await users.byId(checked.id);
        if (!user || user.disabledAt !== null || user.passwordHash !== checked.passwordHash) throw new ApiError("unauthorized", WRONG);
        const refused = shutOut(user);
        if (refused) throw new ApiError("forbidden", refused);
        if (token.kind === "api" && user.role === "operator")
          throw new ApiError("forbidden", "operators can't create tokens: use the web UI");
        const { record, created } = newRecord(token.name, token.scope ?? "full", user.id, token.kind);
        await tokens.create(record);
        const session = token.kind === "session";
        await add({
          action: session ? "session.create" : "token.create",
          target: record.name,
          data: { id: record.id, scope: record.scope, password: true },
          by: { user: user.name, via: session ? "web" : "cli" },
        });
        return created;
      });
    },
    async createToken(
      name: string,
      { scope = "full", userId = null, kind = "api" }: { scope?: TokenScope; userId?: string | null; kind?: TokenKind } = {},
    ): Promise<TokenCreated> {
      const { record, created } = newRecord(name, scope, userId, kind);
      await audit.change(async ({ tokens }, add) => {
        await tokens.create(record);
        await add({ action: "token.create", target: name, data: { id: record.id, scope } });
      });
      return created;
    },
    async list(reach: TokenFilter = {}): Promise<Token[]> {
      return (await repos.tokens.list(reach)).map(publicToken);
    },
    async revoke(id: string, reach: TokenFilter = {}) {
      await audit.change(async ({ tokens }, record) => {
        const token = (await tokens.list(reach)).find((t) => t.id === id);
        if (!token || !(await tokens.delete(id, reach))) throw new ApiError("not_found", `no token with id ${id}`);
        const action = token.kind === "session" ? "session.revoke" : "token.revoke";
        await record({ action, target: token.name, data: { id } });
      });
      await recheck();
    },
    /** Signing out works whether or not it can be recorded. */
    async signOut(session: { id: string; name: string }) {
      if (!(await repos.tokens.delete(session.id))) return;
      await audit.attempt({ action: "session.delete", target: session.name, data: { id: session.id } });
      await recheck();
    },
  };
}
export type AuthService = ReturnType<typeof authService>;
