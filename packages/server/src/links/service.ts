/**
 * Takeover links: who may make one, what using it gives, and when that ends. Only hashes of a link's secret and of its
 * session are kept, and neither is ever put in an entry, an event or an error.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ApiError,
  type GlobalSettings,
  type LinkCreated,
  type LinkInfo,
  type LinkSessionInfo,
  type LinkSummary,
  type RunStatus,
} from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import type { SignInLimits } from "../auth/limits.ts";
import { WrongPassword } from "../auth/limits.ts";
import { tokenHash } from "../auth/secrets.ts";
import type { Clock } from "../clock.ts";
import type { AcceptedSource } from "../http/request-source.ts";
import type { LicenceService } from "../licence/service.ts";
import { activeController } from "../runs/control.ts";
import type { LinkRecord, Repos, RunRecord, UserRecord } from "../store/repos/index.ts";

/** How long the session a link gives lasts at most. */
export const LINK_SESSION_MS = 60 * 60_000;

/** The one answer for a link that's wrong, used, ended or revoked, so that none of them can be told apart. */
export const LINK_GONE = "this link doesn't work: it was used, has ended, or isn't one";

const LINK_PATH = "/link";
const LICENCE_NEEDED = "takeover links need a team licence";
const OVER: ReadonlySet<RunStatus> = new Set<RunStatus>(["done", "failed", "stopped"]);

/** A live session from a link: one run, for someone who signed in (`user`) or anyone who had the link. */
export type LinkSession = {
  linkId: string;
  runId: string;
  profile: string;
  automation: string;
  /** Null: used without a sign-in. */
  user: { id: string; name: string } | null;
  /** How it shows up as the run's controller. */
  name: string;
  /** Who its claims are made as, for the live view. */
  claimUser: string;
  until: string;
};

export type LinkMaker = { userId: string | null; name: string };

/** A signed-in browser that presses a link's button, or the user a password was checked for. */
export type LinkUser = {
  userId: string;
  tokenId: string | null;
  /** The hash the typed password was checked against. */
  passwordHash?: string | null;
};

const shortId = (id: string) => id.slice(0, 8);

export type LinksDeps = {
  repos: Pick<Repos, "links" | "runs" | "users" | "tokens">;
  audit: Pick<AuditLog, "change" | "attempt">;
  clock: Clock;
  licence: Pick<LicenceService, "has">;
  settings: () => Promise<Pick<GlobalSettings, "linkMinutes" | "linksWithoutSignIn">>;
  /** The start of a link's address, e.g. `https://baton.example.com`. */
  base: () => string;
  /** Limits on wrong links, apart from those on passwords: a right link must not reset an address's wrong passwords. */
  limits: SignInLimits;
  /** Gives back what a link's session holds. */
  release: (runId: string, linkId: string) => Promise<void>;
  newSecret?: () => string;
  newId?: () => string;
  onError?: (context: string, error: unknown) => void;
};

export function linksService({
  repos,
  audit,
  clock,
  licence,
  settings,
  base,
  limits,
  release,
  newSecret = () => randomBytes(32).toString("base64url"),
  newId = randomUUID,
  onError = () => {},
}: LinksDeps) {
  const now = () => clock.now().toISOString();
  /** What of a user a session is tied to: another password or role ends it. */
  const stampOf = (u: UserRecord) => tokenHash(`${u.passwordHash}|${u.role}`);
  const enabled = (u: UserRecord | undefined): u is UserRecord => u !== undefined && u.disabledAt === null;

  async function creatorStays(link: LinkRecord): Promise<boolean> {
    return link.creatorId === null || enabled(await repos.users.byId(link.creatorId));
  }

  /** The run of a link that can still be used, or null. */
  async function usable(link: LinkRecord): Promise<RunRecord | null> {
    if (link.usedAt !== null || link.revokedAt !== null || link.expiresAt <= now() || !licence.has("team")) return null;
    const run = await repos.runs.get(link.runId);
    return run && !OVER.has(run.status) && (await creatorStays(link)) ? run : null;
  }

  /** What a link's session stands for now, or null once it has ended for any reason. */
  async function current(link: LinkRecord): Promise<LinkSession | null> {
    const session = link.session;
    if (!session || link.revokedAt !== null || session.until <= now() || !licence.has("team")) return null;
    const run = await repos.runs.get(link.runId);
    if (!run || OVER.has(run.status) || !(await creatorStays(link))) return null;
    let user: LinkSession["user"] = null;
    if (session.userId === null) {
      if (!(await settings()).linksWithoutSignIn) return null;
    } else {
      const found = await repos.users.byId(session.userId);
      if (!enabled(found) || stampOf(found) !== session.userStamp) return null;
      if (session.tokenId !== null && !(await repos.tokens.list({ userId: found.id })).some((t) => t.id === session.tokenId)) return null;
      user = { id: found.id, name: found.name };
    }
    return {
      linkId: link.id,
      runId: run.id,
      profile: run.profile,
      automation: run.automation,
      user,
      name: user ? `${user.name} (link ${shortId(link.id)})` : `link ${shortId(link.id)}`,
      claimUser: user ? user.id : `link:${link.id}`,
      until: session.until,
    };
  }

  const info = (s: LinkSession): LinkSessionInfo => ({
    runId: s.runId,
    profile: s.profile,
    name: s.name,
    until: s.until,
    signedIn: s.user !== null,
  });

  /** A refused link in the audit log, by its id where it's one of ours; unknown ones at most once a minute. */
  async function refused(source: AcceptedSource, link: LinkRecord | undefined): Promise<void> {
    const address = source.kind === "socket" ? null : source.address;
    if (!link && address !== null && !limits.shouldReport(address)) return;
    await audit.attempt({ action: "link.refused", target: link?.id ?? null, data: link ? { run: link.runId } : {}, by: { address } });
  }

  /** The link behind a secret, if it can be used; wrong ones count towards the address's limit. */
  async function find(source: AcceptedSource, secret: string): Promise<{ link: LinkRecord; run: RunRecord }> {
    const address = source.kind === "socket" ? null : source.address;
    return limits.run({ address, name: address ?? "", outside: source.kind === "outside" }, async () => {
      const link = await repos.links.bySecretHash(tokenHash(secret));
      const run = link ? await usable(link) : null;
      if (link && run) return { link, run };
      await refused(source, link);
      throw new WrongPassword("not_found", LINK_GONE);
    });
  }

  const watched = new Set<{ hash: string; cut: () => void }>();

  /** Ends what no longer holds: sessions (giving back what they hold), links of a maker who is gone, open live views. */
  async function recheck(): Promise<void> {
    for (const link of await repos.links.live(now())) {
      if (link.session) {
        if (!(await current(link)) && (await repos.links.endSession(link.id))) await release(link.runId, link.id);
      } else if (!(await creatorStays(link))) await repos.links.revoke(link.id, now());
    }
    for (const watch of [...watched]) {
      const link = await repos.links.bySessionHash(watch.hash);
      if (link && (await current(link))) continue;
      if (watched.delete(watch)) watch.cut();
    }
  }

  async function session(secret: string): Promise<LinkSession | null> {
    const link = await repos.links.bySessionHash(tokenHash(secret));
    return link ? current(link) : null;
  }

  return {
    session,
    recheck,
    info,

    /** Makes a link for a waiting run. Its address is in the answer and nowhere else. */
    async create(runId: string, maker: LinkMaker): Promise<LinkCreated> {
      if (!licence.has("team")) throw new ApiError("forbidden", LICENCE_NEEDED);
      const { linkMinutes } = await settings();
      const id = newId();
      const secret = newSecret();
      const at = clock.now();
      const expiresAt = new Date(at.getTime() + linkMinutes * 60_000).toISOString();
      await audit.change(async (tx, record) => {
        const run = await tx.runs.get(runId);
        if (!run) throw new ApiError("not_found", `no run ${runId}`);
        if (run.status !== "needs_takeover")
          throw new ApiError("conflict", `a link is for a run waiting for a takeover (this one is ${run.status})`);
        await tx.links.create({
          id,
          runId,
          secretHash: tokenHash(secret),
          createdAt: at.toISOString(),
          expiresAt,
          createdBy: maker.name,
          creatorId: maker.userId,
        });
        await record({ action: "link.create", target: id, data: { run: runId, profile: run.profile, expiresAt } });
      });
      return { id, url: `${base()}${LINK_PATH}#${secret}`, expiresAt };
    },

    async list(): Promise<LinkSummary[]> {
      const out: LinkSummary[] = [];
      for (const link of await repos.links.live(now())) {
        const s = link.session ? await current(link) : null;
        const run = s ? await repos.runs.get(link.runId) : await usable(link);
        if (!run) continue;
        out.push({
          id: link.id,
          runId: run.id,
          automation: run.automation,
          profile: run.profile,
          createdBy: link.createdBy,
          createdAt: link.createdAt,
          expiresAt: link.expiresAt,
          state: s ? "in_use" : "open",
          usedBy: s ? (s.user?.name ?? "no sign-in") : null,
          sessionUntil: s?.until ?? null,
        });
      }
      return out;
    },

    async revoke(linkId: string): Promise<void> {
      const link = await audit.change(async (tx, record) => {
        const found = await tx.links.byId(linkId);
        if (!found || found.revokedAt !== null) throw new ApiError("not_found", `no open link with id ${linkId}`);
        await tx.links.revoke(linkId, now());
        await record({ action: "link.revoke", target: linkId, data: { run: found.runId } });
        return found;
      });
      if (link.session) await release(link.runId, link.id);
      await recheck();
    },

    /** What the link's page shows. Uses nothing up. */
    async open(source: AcceptedSource, secret: string, signedInAs: string | null, held: string | undefined): Promise<LinkInfo> {
      // The same link again in a browser that still has its session: not a wrong try, and it can go on.
      const own = held === undefined ? undefined : await repos.links.bySessionHash(tokenHash(held));
      const live = own && own.secretHash === tokenHash(secret) ? await current(own) : null;
      if (live) {
        const run = await repos.runs.get(live.runId);
        return {
          automation: live.automation,
          profile: live.profile,
          reason: run?.reason ?? null,
          needsSignIn: false,
          signedInAs,
          controlled: false,
          session: info(live),
        };
      }
      const { link, run } = await find(source, secret);
      await audit.attempt({ action: "link.open", target: link.id, data: { run: run.id } });
      return {
        automation: run.automation,
        profile: run.profile,
        reason: run.reason,
        needsSignIn: signedInAs === null && !(await settings()).linksWithoutSignIn,
        signedInAs,
        controlled: activeController(run, clock.now()) !== null,
        session: null,
      };
    },

    /**
     * Uses the link up and starts its session; the returned secret is only for the browser's cookie. `user`: who
     * signed in for it, asked for after the link is known to be good, so a wrong link never gets a password checked.
     */
    async use(
      source: AcceptedSource,
      secret: string,
      user: () => Promise<LinkUser | null>,
    ): Promise<{ secret: string; info: LinkSessionInfo }> {
      const { link } = await find(source, secret);
      const who = await user();
      if (!who && !(await settings()).linksWithoutSignIn)
        throw new ApiError("unauthorized", "sign in to use this link", { needsSignIn: true });
      const session = newSecret();
      const at = clock.now();
      const until = new Date(at.getTime() + LINK_SESSION_MS).toISOString();
      const used = await audit.change(async (tx, record) => {
        const found = who ? await tx.users.byId(who.userId) : undefined;
        const changed = typeof who?.passwordHash === "string" && who.passwordHash !== found?.passwordHash;
        if (who && (!enabled(found) || changed)) throw new ApiError("unauthorized", "sign in to use this link", { needsSignIn: true });
        const run = await tx.runs.get(link.runId);
        if (!run || OVER.has(run.status)) return false;
        const took = await tx.links.use(link.id, at.toISOString(), {
          hash: tokenHash(session),
          until,
          userId: found?.id ?? null,
          userStamp: found ? stampOf(found) : null,
          tokenId: who?.tokenId ?? null,
        });
        if (!took) return false;
        await record({
          action: "link.use",
          target: link.id,
          data: { run: run.id, profile: run.profile, signedIn: found !== undefined },
          by: found ? { user: found.name, via: `link:${link.id}` } : { user: null, via: `link:${link.id}` },
        });
        return true;
      });
      if (!used) {
        await refused(source, link);
        throw new ApiError("not_found", LINK_GONE);
      }
      const made = await repos.links.bySessionHash(tokenHash(session));
      const live = made && (await current(made));
      if (!live) throw new ApiError("not_found", LINK_GONE);
      return { secret: session, info: info(live) };
    },

    /** Signing out of a link's session. */
    async end(secret: string): Promise<void> {
      const link = await repos.links.bySessionHash(tokenHash(secret));
      if (!link || !(await repos.links.endSession(link.id))) return;
      await audit.attempt({ action: "link.end", target: link.id, data: { run: link.runId } });
      await release(link.runId, link.id);
      await recheck();
    },

    /**
     * For a connection that stays open (the live view): `cut` is called once the session ends, within `everyMs` of
     * that at the latest. Returns how to stop watching.
     */
    watch(secret: string, cut: () => void, everyMs = 2000): () => void {
      const watch = { hash: tokenHash(secret), cut };
      watched.add(watch);
      const check = () =>
        void session(secret)
          .then((s) => {
            if (!s && watched.delete(watch)) {
              clearInterval(timer);
              watch.cut();
            }
          })
          .catch((e: unknown) => onError("checking a takeover link's session", e));
      const timer = setInterval(check, everyMs);
      timer.unref?.();
      check();
      return () => {
        clearInterval(timer);
        watched.delete(watch);
      };
    },
  };
}
export type LinksService = ReturnType<typeof linksService>;
