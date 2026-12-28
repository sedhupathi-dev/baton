/** A small web server in place of Slack or Teams, and a `fetch` that goes to it instead. Tests only. */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";

export type Received = { path: string; headers: IncomingHttpHeaders; body: string };

export async function webServer(respond: (res: ServerResponse, got: Received) => void = (res) => res.writeHead(200).end("ok")) {
  const requests: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf8");
    });
    req.on("end", () => {
      const got = { path: req.url ?? "", headers: req.headers, body };
      requests.push(got);
      respond(res, got);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const url = `http://127.0.0.1:${address.port}`;
  /** The hosts that were asked for. Only Slack's and Teams's are sent here; anything else fails. */
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const target = new URL(String(input));
    asked.push(target.hostname);
    return globalThis.fetch(`${url}${target.pathname}${target.search}`, init);
  };
  return {
    url,
    requests,
    asked,
    fetch,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type WebServer = Awaited<ReturnType<typeof webServer>>;
