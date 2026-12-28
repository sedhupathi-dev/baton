import type { CdpConnection } from "../../live/cdp.ts";

const TIMEOUT_MS = 10_000;

/** Chrome's own redirect to https: a 307, marked as not from the site, to the same address. */
function upgradeOf(url: string, status: number | undefined, header: (name: string) => string | undefined): string | undefined {
  const to = header("location");
  if (status !== 307 || to === undefined || header("non-authoritative-reason") === undefined) return undefined;
  const secure = new URL(url);
  if (secure.protocol !== "http:") return undefined;
  secure.protocol = "https:";
  return new URL(to, url).href === secure.href ? secure.href : undefined;
}

const withoutHash = (url: string) => {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
};

/** An answer below 500 means the connection works; 407 is the proxy refusing, so the site was never asked. */
const works = (status: number | undefined) => status !== undefined && status < 500 && status !== 407;

/**
 * The connection check of a proxied profile: `online` from network.ts, asked through the browser. Node's own requests
 * would go past the proxy, to the very sites it's for, so nothing here ever falls back to one.
 *
 * The HEAD requests are sent by a hidden tab, which isn't a page to scripts or the live view and lives only as long as
 * this connection: closing it closes the tab, however the check ends. No cookies are sent or stored. The status is read
 * when the answer arrives, and the request is ended there, so a redirect isn't followed.
 *
 * For a site that's https only (HSTS, all of `.app` and `.dev`), Chrome answers an `http://` request with a redirect
 * of its own, without asking anyone. That says nothing about the connection, so the https address is asked instead.
 */
export async function onlineThroughBrowser(
  urls: readonly string[],
  connect: () => Promise<CdpConnection>,
  timeoutMs = TIMEOUT_MS,
): Promise<boolean> {
  if (urls.length === 0) return true;
  let connection: CdpConnection | undefined;
  let over = false;
  let timer: NodeJS.Timeout | undefined;
  const work = async () => {
    const targets = urls.map(withoutHash);
    const opened = await connect();
    // Too late: the check gave up while this was connecting.
    if (over) return opened.close();
    connection = opened;
    const { targetId } = await opened.send("Target.createTarget", { url: "about:blank", hidden: true });
    const { sessionId } = await opened.send("Target.attachToTarget", { targetId, flatten: true });
    const statuses = new Map<string, number>();
    /** Addresses Chrome redirected by itself, and where to. */
    const upgraded = new Map<string, string>();
    opened.on("Fetch.requestPaused", ({ requestId, request, responseStatusCode, responseHeaders }, from) => {
      if (from !== sessionId) return;
      const header = (name: string) => responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
      const to = upgradeOf(request.url, responseStatusCode, header);
      if (to !== undefined) upgraded.set(request.url, to);
      else if (responseStatusCode !== undefined) statuses.set(request.url, responseStatusCode);
      void opened.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
    });
    await opened.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] }, sessionId);
    const ask = async (addresses: readonly string[]) => {
      // Not `no-cors`: Chrome then refuses `redirect: "manual"` and sends nothing.
      const expression = `Promise.all(${JSON.stringify(addresses)}.map((url) => fetch(url, { method: "HEAD", redirect: "manual", credentials: "omit", cache: "no-store" }).catch(() => {}))).then(() => 1)`;
      await opened.send("Runtime.evaluate", { expression, awaitPromise: true }, sessionId);
    };
    await ask(targets);
    if (upgraded.size > 0) await ask([...upgraded.values()]);
    return targets.map((url) => upgraded.get(url) ?? url).every((url) => works(statuses.get(url)));
  };
  try {
    return (
      (await Promise.race([
        work(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ])) === true
    );
  } catch {
    return false;
  } finally {
    over = true;
    clearTimeout(timer);
    connection?.close();
  }
}
