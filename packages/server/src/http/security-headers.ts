import type { Context, MiddlewareHandler } from "hono";

/**
 * What the web UI needs and no more: its own scripts, styles, pictures and WebSocket. `data:` and `blob:` pictures
 * are the icon and the live view. Nothing may frame it.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Half a year: long enough for a browser to keep insisting on https. */
const HSTS = "max-age=15552000";

/** Headers on every answer. `https`: whether it goes out through a trusted proxy over https. */
export const securityHeaders =
  (https: (c: Context) => boolean): MiddlewareHandler =>
  async (c, next) => {
    await next();
    c.res.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    c.res.headers.set("X-Frame-Options", "DENY");
    c.res.headers.set("Referrer-Policy", "no-referrer");
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    if (https(c)) c.res.headers.set("Strict-Transport-Security", HSTS);
  };
