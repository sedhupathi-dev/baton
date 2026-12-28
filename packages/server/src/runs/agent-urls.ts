/** Which addresses an agent token may open and read. Used by the HTTP policy and by the page tool. */

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True only for `http:` or `https:` URLs (parsed with `URL`; rejects control chars and other schemes). */
export function isHttpUrl(raw: string): boolean {
  if (hasControlChar(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** True for `http:`, `https:`, or `about:blank` (what an agent token's page tool may read or act on). */
export function isAllowedAgentTabUrl(raw: string): boolean {
  if (isHttpUrl(raw)) return true;
  if (hasControlChar(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "about:" && u.pathname === "blank" && u.search === "" && u.hash === "";
  } catch {
    return false;
  }
}
