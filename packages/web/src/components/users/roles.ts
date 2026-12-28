import type { UserRole } from "@baton/shared";

/** The roles in the order they're offered, each with what it may do in one line. */
export const ROLES: readonly { value: UserRole; label: string; description: string }[] = [
  { value: "operator", label: "Operator", description: "Sees runs, takes over and solves them in the live view, and starts runs." },
  { value: "developer", label: "Developer", description: "Also works with automations, profiles, secrets and browsers." },
  { value: "admin", label: "Admin", description: "Everything, including users, the licence, hooks and settings." },
];
