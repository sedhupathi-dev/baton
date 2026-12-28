/** Which channels hear about what. */
import type { ChannelEvent } from "@baton/shared";
import type { ChannelRecord } from "../store/repos/index.ts";

export const EVENT_OF: Readonly<Record<string, ChannelEvent>> = {
  "run.needs_takeover": "needs_takeover",
  "run.failed": "failed",
  "run.parked": "parked",
  "run.done": "done",
};

/** `profile`: the run's, by id; null when it's gone. A channel limited to some hears nothing about other ones. */
export function follows(channel: ChannelRecord, event: ChannelEvent, profile: { id: string; groupId: string } | null): boolean {
  const { events, groups, profiles } = channel.config;
  if (channel.paused || !events.includes(event)) return false;
  if (groups.length === 0 && profiles.length === 0) return true;
  return profile !== null && (profiles.includes(profile.id) || groups.includes(profile.groupId));
}
