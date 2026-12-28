/**
 * The secret of a takeover link, after `#` in its address. Taken out of the address at once, so that it isn't left in
 * the address bar or the history, and kept only in memory.
 */
const PATH = "/link";
let secret = "";
const listeners = new Set<() => void>();

function take(): void {
  if (window.location.pathname !== PATH || window.location.hash.length < 2) return;
  secret = window.location.hash.slice(1);
  window.history.replaceState(window.history.state, "", PATH);
  for (const listener of listeners) listener();
}

take();
// Another link pasted while the page is open only changes the part after `#`, which loads nothing.
window.addEventListener("hashchange", take);

export const linkSecret = () => secret;
export function onLinkSecret(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
