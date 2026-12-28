/** Delivers one message to one channel. */
import { ApiError, type ChannelKind, type MailSecurity } from "@baton/shared";
import { webhookUrl } from "./address.ts";
import { SendError, sendErrorOf } from "./send-error.ts";
import { sendMail } from "./smtp.ts";
import { BODIES, type Message, mailParts } from "./text.ts";

/** Where to, with what's needed to get in. */
export type Destination =
  | { kind: "slack" | "teams"; webhook: string }
  | {
      kind: "email";
      host: string;
      port: number;
      security: MailSecurity;
      user: string | null;
      password: string | null;
      from: string;
      to: readonly string[];
    };

/**
 * How it gets out. Only code that builds the server can set this (tests point it at servers of their own); nothing in
 * the settings, the environment or a request does.
 */
export type Outbound = {
  fetch?: typeof globalThis.fetch;
  /** Certificates to trust for mail instead of the system's. */
  ca?: string | undefined;
};

export type Send = (to: Destination, message: Message, signal: AbortSignal) => Promise<void>;

const NAMES: Record<Exclude<ChannelKind, "email">, string> = { slack: "Slack", teams: "Teams" };

export const SEND_TIMEOUT_MS = 20_000;

export function sender({ fetch: fetchFn = globalThis.fetch, ca }: Outbound = {}, timeoutMs = SEND_TIMEOUT_MS): Send {
  return async (to, message, stop) => {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
    if (to.kind === "email") {
      await sendMail({ ...to, ...mailParts(message) }, { signal, ca });
      return;
    }
    const name = NAMES[to.kind];
    let status: number;
    let retryAfter: string | null;
    try {
      // Checked again, whatever is stored.
      const url = webhookUrl(to.kind, to.webhook);
      const res = await fetchFn(url.href, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", "user-agent": "baton" },
        body: JSON.stringify(BODIES[to.kind](message)),
        redirect: "manual",
        signal,
      });
      status = res.status;
      retryAfter = res.headers.get("retry-after");
      await res.body?.cancel().catch(() => {});
    } catch (e) {
      if (signal.aborted) throw new SendError(`${name} didn't answer in time`);
      // Baton's own words, which repeat nothing.
      if (e instanceof ApiError) throw new SendError(e.message);
      throw sendErrorOf(e, name);
    }
    if (status >= 300 && status < 400) throw new SendError(`${name} answered with a redirect (${status}), which isn't followed`);
    if (status < 200 || status >= 300) {
      // The service's own text: seconds and nothing else.
      const wait = status === 429 && retryAfter !== null && /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) * 1000 : undefined;
      throw new SendError(`${name} answered ${status}`, wait);
    }
  };
}
