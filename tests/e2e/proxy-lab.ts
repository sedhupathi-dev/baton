/**
 * A proxy and a site on this machine for the proxy tests. The names end in `.test`, which only the proxy knows, so
 * anything that reaches the site under such a name went through it. The proxy records what it's asked for; the site
 * records what reaches it without the proxy.
 */
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, request } from "node:http";
import { type AddressInfo, createConnection, createServer as createTcpServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

export const PROXY_USER = "acct-a";
export const PROXY_PASSWORD = "Heron-proxy-9043";
export const PROXY_LOGIN = `${PROXY_USER}:${PROXY_PASSWORD}`;

/** This machine's address on its network, or null: Chrome goes through a proxy for it, unlike `localhost`. */
export const lanAddress = (): string | null =>
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a && a.family === "IPv4" && !a.internal)?.address ?? null;

/** In a page: it names its own icon, so Chrome doesn't ask the site for one, at whatever time it likes. */
const NO_ICON = '<link rel="icon" href="data:,">';

export type ProxyLab = Awaited<ReturnType<typeof startProxyLab>>;

/** `password: null` = a proxy that asks for none. */
export async function startProxyLab({ password = PROXY_PASSWORD }: { password?: string | null } = {}) {
  const log = {
    proxy: [] as string[],
    direct: [] as string[],
    refused: [] as string[],
    udp: 0,
    authorization: [] as string[],
    cookies: [] as string[],
  };
  /** Set to have the proxy refuse everyone from then on. */
  const state = { refuse: false, lastPort: 0 };
  /**
   * Ports the proxy is connected from, which tells its requests to the site from direct ones: how many connections
   * each one has. A port is forgotten once its connection is over, as anything may use it next.
   */
  const fromProxy = new Map<number, number>();
  const usePort = (port: number, by: 1 | -1) => {
    const uses = (fromProxy.get(port) ?? 0) + by;
    if (uses > 0) fromProxy.set(port, uses);
    else fromProxy.delete(port);
  };
  const sockets = new Set<Socket>();
  const track = (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
  };
  const listen = async (server: Server, host: string): Promise<number> => {
    server.on("connection", track);
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    return (server.address() as AddressInfo).port;
  };
  /** Recorded a moment later: the proxy learns its own port after the other end may have seen the connection. */
  const SETTLED_MS = 300;
  const arrived = (socket: Socket, what: string) => {
    const port = socket.remotePort ?? 0;
    setTimeout(() => !fromProxy.has(port) && log.direct.push(what), SETTLED_MS);
  };

  const site = createServer((q, r) => {
    const host = (q.headers.host ?? "").replace(/:\d+$/, "");
    const url = new URL(q.url ?? "/", "http://site");
    arrived(q.socket, `${host}${url.pathname}`);
    if (q.headers.cookie) log.cookies.push(`${q.method} ${url.pathname} ${q.headers.cookie}`);
    r.setHeader("access-control-allow-origin", "*");
    r.setHeader("cache-control", "no-store");
    const script = (body: string) => r.setHeader("content-type", "text/javascript").end(body);
    const fetchThen = (from: string, post: string) =>
      `fetch(${JSON.stringify(from)}).then((x) => x.text()).then((t) => ${post}(t), (e) => ${post}("failed " + e))`;
    const target = url.searchParams.get("url") ?? "";
    if (url.pathname === "/worker.js") return script(fetchThen(target, "postMessage"));
    if (url.pathname === "/shared.js") return script(`onconnect = (e) => ${fetchThen(target, "e.ports[0].postMessage")}`);
    if (url.pathname === "/sw.js") {
      return script(`onmessage = (e) => e.waitUntil(${fetchThen(target, "e.source.postMessage")})`);
    }
    if (url.pathname === "/file") return r.setHeader("content-disposition", "attachment; filename=report.txt").end("report");
    if (url.pathname === "/cookie") {
      return r.setHeader("set-cookie", "visited=yes").setHeader("content-type", "text/html").end(`${NO_ICON}set`);
    }
    if (url.pathname === "/redirect") return r.writeHead(302, { location: target }).end();
    if (url.pathname === "/status") return r.writeHead(Number(url.searchParams.get("code"))).end();
    if (url.pathname === "/private") {
      const sent = q.headers.authorization;
      if (!sent) return r.writeHead(401, { "www-authenticate": 'Basic realm="site"' }).end("sign in");
      log.authorization.push(Buffer.from(sent.slice(6), "base64").toString());
      return r.end("signed in");
    }
    r.setHeader("content-type", "text/html").end(`<title>page</title>${NO_ICON}<body>at ${host}${url.pathname}</body>`);
  });
  site.on("upgrade", (q: IncomingMessage, s: Socket) => {
    arrived(s, `ws ${q.headers.host}`);
    const accept = createHash("sha1").update(`${q.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });

  const wanted = password === null ? null : `Basic ${Buffer.from(`${PROXY_USER}:${password}`).toString("base64")}`;
  const allowed = (q: IncomingMessage) => !state.refuse && (wanted === null || q.headers["proxy-authorization"] === wanted);
  const challenge = { "proxy-authenticate": 'Basic realm="proxy"', "content-length": "0" };
  const lan = lanAddress();
  /** `.test` names and this machine; anything else stays unreached, as this test never leaves the machine. */
  const reach = (host: string) => (host === lan ? host : host === "localhost" || host.endsWith(".test") ? "127.0.0.1" : null);
  const connectTo = (host: string, port: number, connected: (up: Socket) => void, failed: () => void) => {
    const to = reach(host);
    if (to === null) return failed();
    const up = createConnection(port, to, () => {
      const from = up.localPort ?? 0;
      state.lastPort = from;
      usePort(from, 1);
      // Twice as long as an arrival takes to be recorded: the last one on this connection is settled by then.
      up.once("close", () => setTimeout(() => usePort(from, -1), 2 * SETTLED_MS));
      connected(up);
    });
    track(up);
    up.on("error", failed);
  };

  const proxy = createServer((q, r) => {
    if (!allowed(q)) {
      log.refused.push(`${q.method} ${q.url}`);
      return r.writeHead(407, challenge).end();
    }
    log.proxy.push(`${q.method} ${q.url}`);
    const url = new URL(q.url ?? "");
    const { "proxy-authorization": _login, ...headers } = q.headers;
    const bad = () => (r.headersSent ? r.destroy() : r.writeHead(502).end("no such host"));
    connectTo(
      url.hostname,
      Number(url.port || 80),
      (up) => {
        const options = { createConnection: () => up, method: q.method, path: url.pathname + url.search, headers };
        const onward = request(options, (answer) => {
          r.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(r);
        });
        onward.on("error", bad);
        q.pipe(onward);
      },
      bad,
    );
  });
  proxy.on("connect", (q: IncomingMessage, s: Socket, head: Buffer) => {
    if (!allowed(q)) {
      log.refused.push(`CONNECT ${q.url}`);
      return s.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\n\r\n');
    }
    log.proxy.push(`CONNECT ${q.url}`);
    const at = (q.url ?? "").lastIndexOf(":");
    connectTo(
      (q.url ?? "").slice(0, at),
      Number((q.url ?? "").slice(at + 1)),
      (up) => {
        s.write("HTTP/1.1 200 OK\r\n\r\n");
        up.write(head);
        up.pipe(s);
        s.pipe(up);
      },
      () => s.destroy(),
    );
  });

  /** SOCKS5 without a password, for names: what Chrome speaks to a `socks5://` proxy. */
  const socks = createTcpServer((s) => {
    s.once("data", () => {
      s.write(Buffer.from([5, 0]));
      s.once("data", (ask: Buffer) => {
        if (ask[3] !== 3) return s.destroy();
        const host = ask.subarray(5, 5 + (ask[4] as number)).toString();
        const port = ask.readUInt16BE(5 + (ask[4] as number));
        log.proxy.push(`SOCKS ${host}:${port}`);
        connectTo(
          host,
          port,
          (up) => {
            s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            up.pipe(s);
            s.pipe(up);
          },
          () => s.destroy(),
        );
      });
    });
  });

  const udp = createSocket("udp4");
  udp.on("message", () => log.udp++);
  await new Promise<void>((resolve) => udp.bind(0, "0.0.0.0", resolve));
  const turn = createTcpServer((s) => arrived(s, "turn"));

  const sitePort = await listen(site, "0.0.0.0");
  const proxyPort = await listen(proxy, "127.0.0.1");
  const socksPort = await listen(socks, "127.0.0.1");
  const turnPort = await listen(turn, "0.0.0.0");
  return {
    log,
    state,
    sitePort,
    proxyPort,
    socksPort,
    turnPort,
    udpPort: udp.address().port,
    url: `http://127.0.0.1:${proxyPort}`,
    at: (host: string, path = "/") => `http://${host}:${sitePort}${path}`,
    /** Forgets what was recorded and refuses nobody again. Waits for arrivals that are still to be recorded. */
    async reset() {
      await new Promise((r) => setTimeout(r, 2 * SETTLED_MS));
      state.refuse = false;
      for (const entries of [log.proxy, log.direct, log.refused, log.authorization, log.cookies]) entries.length = 0;
      log.udp = 0;
    },
    async stop() {
      for (const s of sockets) s.destroy();
      for (const server of [site, proxy, socks, turn]) server.close();
      udp.close();
    },
  };
}
