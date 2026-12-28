/** What the signed-in user's role sees. Hiding is comfort only: the server decides on every request. */
import { type AccessRouteName, mayCall, type UserRole } from "@baton/shared";
import { useQuery } from "@tanstack/react-query";
import { api, keys } from "./api.ts";

export const sessionQuery = { queryKey: keys.session, queryFn: () => api.call("session.get"), staleTime: 60_000 };

export const can = (role: UserRole, what: AccessRouteName): boolean => mayCall(role, what);

/** The route a page stands or falls with: who may call it, sees the page and its link. */
export const PAGES = {
  automations: "automations.add",
  profiles: "profiles.get",
  events: "events.list",
  trash: "trash.list",
  settings: "secrets.list",
  users: "users.list",
} as const satisfies Record<string, AccessRouteName>;

/**
 * Who is signed in. `name` is null without a user. Pages are only shown once the session is known (see the router),
 * so the role standing in until then is never what someone else sees.
 */
export function useMe(): { name: string | null; role: UserRole } {
  const session = useQuery(sessionQuery);
  return { name: session.data?.name ?? null, role: session.data?.role ?? "admin" };
}

/**
 * Operators are sent runs without input, state and files, and see only the tabs of a run they hold. No route says so
 * (the server leaves it out of its answers), so it's asked about the role.
 */
export const useIsOperator = (): boolean => useMe().role === "operator";

export function useCan(): (what: AccessRouteName) => boolean {
  const { role } = useMe();
  return (what) => can(role, what);
}
