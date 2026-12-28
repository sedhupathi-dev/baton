import type { ProxyAddress } from "@baton/shared";
import type { CdpConnection } from "../live/cdp.ts";

export type ProxyLogin = { address: ProxyAddress; username: string; password: string };

/** A name that never exists: the request only has to reach the proxy. */
const CHECK_URL = "http://proxy-check.invalid/";
const TIMEOUT_MS = 30_000;
const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443 };

/** Whether a challenge comes from the proxy the password is for. */
function isProxy(origin: string, address: ProxyAddress): boolean {
  try {
    const url = new URL(origin.includes("://") ? origin : `http://${origin}`);
    return url.hostname.toLowerCase() === address.host && Number(url.port || DEFAULT_PORTS[url.protocol]) === address.port;
  } catch {
    return false;
  }
}

/**
 * Gives a newly opened browser the proxy's name and password: one request is sent through the proxy, its challenge is
 * answered over CDP, and interception is switched off again. Chrome keeps the password in memory and sends it with
 * everything after that: tabs, popups, frames, workers, WebSockets and downloads.
 *
 * Interception must not stay on: while a browser-wide one is, Chrome asks only it about websites' own sign-ins (a
 * script's `httpCredentials` would never be asked), it doesn't see WebSockets, and every request waits for it.
 *
 * Throws, without saying which password or proxy, when the browser can't be used. Closes the connection. The time
 * limit covers all of it, connecting too.
 */
export async function signInToProxy(connect: () => Promise<CdpConnection>, login: ProxyLogin, timeoutMs = TIMEOUT_MS): Promise<void> {
  const answered = new Set<string>();
  let refused = false;
  let status: number | undefined;
  let failure: string | undefined;
  const gone = () => {}; // a request that ended meanwhile
  let timer: NodeJS.Timeout | undefined;
  let connection: CdpConnection | undefined;
  let over = false;
  const work = async () => {
    const opened = await connect();
    // Too late: it was given up on while connecting.
    if (over) return opened.close();
    connection = opened;
    opened.on("Fetch.requestPaused", ({ requestId, responseStatusCode }) => {
      // Only the check request is paused with its answer: read the status, and end it there.
      if (responseStatusCode === undefined) return void opened.send("Fetch.continueRequest", { requestId }).catch(gone);
      status = responseStatusCode;
      void opened.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(gone);
    });
    opened.on("Fetch.authRequired", ({ requestId, authChallenge }) => {
      const ours = authChallenge.source === "Proxy" && isProxy(authChallenge.origin, login.address);
      if (ours && answered.has(requestId)) refused = true;
      const authChallengeResponse =
        ours && !answered.has(requestId)
          ? { response: "ProvideCredentials" as const, username: login.username, password: login.password }
          : { response: "CancelAuth" as const };
      if (ours) answered.add(requestId);
      void opened.send("Fetch.continueWithAuth", { requestId, authChallengeResponse }).catch(gone);
    });
    await opened.send("Fetch.enable", {
      handleAuthRequests: true,
      patterns: [{ urlPattern: "*" }, { urlPattern: CHECK_URL, requestStage: "Response" }],
    });
    const { targetId } = await opened.send("Target.createTarget", { url: "about:blank", background: true });
    const { sessionId } = await opened.send("Target.attachToTarget", { targetId, flatten: true });
    opened.on("Network.loadingFailed", ({ errorText }, from) => {
      if (from === sessionId) failure = errorText;
    });
    await opened.send("Network.enable", {}, sessionId);
    // A redirect from the proxy isn't followed. Not `no-cors`: Chrome then refuses to send the request at all.
    const expression = `fetch(${JSON.stringify(CHECK_URL)}, { redirect: "manual", cache: "no-store" }).then(() => 1, (e) => String(e))`;
    await opened.send("Runtime.evaluate", { expression, awaitPromise: true }, sessionId);
    if (refused || status === 407) throw new Error("the proxy refused the name and password");
    // Without an answer, only a password that was asked for and taken lets us go on.
    if (status === undefined && answered.size === 0) throw new Error(`the proxy didn't answer (${failure ?? "no response"})`);
    await opened.send("Fetch.disable", undefined);
    await opened.send("Target.closeTarget", { targetId });
  };
  try {
    await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the proxy didn't answer in time")), timeoutMs);
      }),
    ]);
  } finally {
    over = true;
    clearTimeout(timer);
    connection?.close(); // which also ends interception
  }
}
