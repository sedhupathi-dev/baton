/** A failure to deliver, in words that are safe to store and show: never an address, a name or a server's own text. */
export class SendError extends Error {
  /** How long the service asked to be left alone. */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = "SendError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** A network or TLS error's code (`ECONNREFUSED`, `CERT_HAS_EXPIRED`): the message itself can hold the host. */
function codeOf(e: unknown): string | null {
  for (let error = e, depth = 0; depth < 4 && typeof error === "object" && error !== null; depth++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code)) return code;
    error = cause;
  }
  return null;
}

export function sendErrorOf(e: unknown, service: string): SendError {
  if (e instanceof SendError) return e;
  const code = codeOf(e);
  return new SendError(`couldn't reach ${service}${code ? ` (${code})` : ""}`);
}
