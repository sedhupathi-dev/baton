/**
 * A message that isn't going to be sent takes its takeover link with it: the link is revoked, unless someone used it
 * already (then the message did arrive).
 */
import type { Record_ } from "../audit/log.ts";
import type { Repos } from "../store/repos/index.ts";

export async function revokeUnused(tx: Pick<Repos, "links">, record: Record_, linkId: string, at: string): Promise<void> {
  const link = await tx.links.byId(linkId);
  if (!link || link.revokedAt !== null || link.usedAt !== null) return;
  await tx.links.revoke(linkId, at);
  await record({ action: "link.revoke", target: linkId, data: { run: link.runId } });
}

/** Drops what waits for a channel. */
export async function dropPending(tx: Pick<Repos, "links" | "messages">, record: Record_, channelId: string, at: string): Promise<void> {
  for (const m of await tx.messages.pending()) {
    if (m.channelId === channelId && m.linkId !== null) await revokeUnused(tx, record, m.linkId, at);
  }
  await tx.messages.drop(channelId);
}
