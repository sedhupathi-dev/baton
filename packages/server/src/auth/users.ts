import { randomUUID } from "node:crypto";
import { ApiError, type User, type UserRole } from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import type { Clock } from "../clock.ts";
import type { LicenceService } from "../licence/service.ts";
import type { Repos, UserRecord } from "../store/repos/index.ts";
import type { UserTx } from "../store/repos/users.ts";
import { WrongPassword } from "./limits.ts";
import { verifyPassword } from "./secrets.ts";
import { newPasswordHash } from "./service.ts";

export type UserChange = { role?: UserRole | undefined; disabled?: boolean | undefined; password?: string | undefined };

const publicUser = (u: UserRecord): User => ({ name: u.name, role: u.role, createdAt: u.createdAt, disabled: u.disabledAt !== null });
const isEnabledAdmin = (u: UserRecord) => u.role === "admin" && u.disabledAt === null;

/**
 * Managing users. Every check and the change that depends on it happen in one transaction, so two requests at once
 * can't, between them, leave no admin or take more seats than there are.
 */
export function usersService({
  repos,
  licence,
  clock,
  changed,
  audit,
}: {
  repos: Pick<Repos, "users">;
  licence: Pick<LicenceService, "has" | "seats">;
  clock: Clock;
  /** Told after a change that may end what someone is doing right now. */
  changed: () => Promise<void>;
  audit: Pick<AuditLog, "change">;
}) {
  const find = async (tx: UserTx, name: string) => {
    const user = await tx.users.byName(name);
    if (!user) throw new ApiError("not_found", `no user named ${name}`);
    return user;
  };
  const requireSeat = async (tx: UserTx) => {
    const seats = licence.seats();
    if (seats === null) return;
    const enabled = (await tx.users.list()).filter((u) => u.disabledAt === null).length;
    if (enabled >= seats) throw new ApiError("conflict", `all ${seats} seats of the licence are in use: disable or delete a user first`);
  };
  /** Without a licence only admins get in, so making more of them (or bringing users back) would get around it. */
  const requireLicenceToLetIn = async (tx: UserTx, user: UserRecord, next: UserRecord) => {
    if (licence.has("team")) return;
    const newAdmin = next.role === "admin" && user.role !== "admin";
    const enabledAgain = user.disabledAt !== null && next.disabledAt === null;
    if (!newAdmin && !enabledAgain) return;
    if (!(await tx.users.list()).some((u) => u.id !== user.id && u.disabledAt === null)) return;
    throw new ApiError(
      "forbidden",
      "without a team licence nobody can be made an admin or be enabled again while another user is enabled: that would be a way around the licence",
    );
  };
  const requireAnotherAdmin = async (tx: UserTx, user: UserRecord) => {
    if (!isEnabledAdmin(user)) return;
    if ((await tx.users.list()).filter(isEnabledAdmin).length <= 1)
      throw new ApiError("conflict", `${user.name} is the last admin: make another user an admin first`);
  };

  return {
    async list(): Promise<User[]> {
      return (await repos.users.list()).map(publicUser);
    },
    async create({ name, role, password }: { name: string; role: UserRole; password: string }): Promise<User> {
      const passwordHash = await newPasswordHash(password);
      return audit.change(async (tx, record) => {
        if (await tx.users.byName(name)) throw new ApiError("conflict", `there is already a user named ${name}`);
        // One admin needs no licence; anyone besides does.
        const first = (await tx.users.list()).length === 0 && role === "admin";
        if (!first && !licence.has("team")) throw new ApiError("forbidden", "more than one user needs a team licence");
        await requireSeat(tx);
        const user = { id: randomUUID(), name, passwordHash, role, createdAt: clock.now().toISOString(), disabledAt: null };
        await tx.users.insert(user);
        await record({ action: "user.create", target: name, data: { role } });
        return publicUser(user);
      });
    },
    /** A new role or password signs the user's browsers out. */
    async update(name: string, change: UserChange): Promise<User> {
      const passwordHash = change.password === undefined ? undefined : await newPasswordHash(change.password);
      const result = await audit.change(async (tx, record) => {
        const user = await find(tx, name);
        const next: UserRecord = {
          ...user,
          role: change.role ?? user.role,
          passwordHash: passwordHash ?? user.passwordHash,
          disabledAt:
            change.disabled === undefined ? user.disabledAt : change.disabled ? (user.disabledAt ?? clock.now().toISOString()) : null,
        };
        if (!isEnabledAdmin(next)) await requireAnotherAdmin(tx, user);
        await requireLicenceToLetIn(tx, user, next);
        if (user.disabledAt !== null && next.disabledAt === null) await requireSeat(tx);
        await tx.users.update(next);
        if (next.role !== user.role || passwordHash !== undefined) await tx.tokens.deleteSessions(user.id);
        const disabled = [user.disabledAt !== null, next.disabledAt !== null];
        await record({
          action: "user.change",
          target: user.name,
          data: {
            ...(next.role !== user.role ? { role: [user.role, next.role] } : {}),
            ...(disabled[0] !== disabled[1] ? { disabled } : {}),
            ...(passwordHash !== undefined ? { password: "changed" } : {}),
          },
        });
        return publicUser(next);
      });
      await changed();
      return result;
    },
    /** Their tokens go with them; what runs recorded keeps their name. */
    async delete(name: string): Promise<void> {
      await audit.change(async (tx, record) => {
        const user = await find(tx, name);
        await requireAnotherAdmin(tx, user);
        await tx.users.delete(user.id);
        await record({ action: "user.delete", target: user.name, data: { role: user.role } });
      });
      await changed();
    },
    /** Someone's own password, proved by the old one. Signs out their other browsers. */
    async changePassword(userId: string, { old, password, keep }: { old: string; password: string; keep: string }): Promise<void> {
      const before = await repos.users.byId(userId);
      if (!before || !(await verifyPassword(old, before.passwordHash)))
        throw new WrongPassword("forbidden", "the current password is wrong");
      const passwordHash = await newPasswordHash(password);
      await audit.change(async (tx, record) => {
        const user = await tx.users.byId(userId);
        // Changed by someone else in the meantime: the old password that was checked isn't theirs any more.
        if (!user || user.passwordHash !== before.passwordHash) throw new ApiError("conflict", "the password was just changed");
        await tx.users.update({ ...user, passwordHash });
        await tx.tokens.deleteSessions(userId, keep);
        await record({ action: "user.password", target: user.name });
      });
      await changed();
    },
  };
}
export type UsersService = ReturnType<typeof usersService>;
