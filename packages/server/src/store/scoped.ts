import { resolveScoped, type ScopedSettings, scopedValues } from "@baton/shared";
import type { Repos } from "./repos/index.ts";

/** A profile's settings as they apply: its own, else its group's, else global, else the default. */
export async function scopedSettingsOf(
  repos: Pick<Repos, "profiles" | "groups" | "settings">,
  profileId: string,
): Promise<ScopedSettings | null> {
  const profile = await repos.profiles.byId(profileId);
  if (!profile) return null;
  const group = await repos.groups.byId(profile.groupId);
  return scopedValues(resolveScoped(await repos.settings.getGlobal(), group?.settings ?? {}, profile.settings));
}
