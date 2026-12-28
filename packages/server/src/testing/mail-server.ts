/** A small mail server for tests, on this machine: it records what was said, in the clear and under TLS. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, TLSSocket, createServer as tlsServer } from "node:tls";
import { promisify } from "node:util";

export type Certificate = { key: string; cert: string };

/** A self-signed certificate for `localhost` and `127.0.0.1`, made now so that no key is kept in the repository. */
export async function testCertificate(name = "localhost"): Promise<Certificate> {
  const dir = await mkdtemp(join(tmpdir(), "baton-cert-"));
  try {
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    const names = name === "localhost" ? "subjectAltName=DNS:localhost,IP:127.0.0.1" : `subjectAltName=DNS:${name}`;
    await promisify(execFile)("openssl", [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-subj", `/CN=${name}`, "-addext", names, "-keyout", key, "-out", cert],
    ]);
    return { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type MailServerOptions = {
  certificate: Certificate;
  security: "starttls" | "tls";
  /** What EHLO offers besides STARTTLS. */
  auth?: string;
  offerStartTls?: boolean;
  /** Sent in the clear right after the answer to STARTTLS, as someone in the middle would. */
  injected?: string;
  /** Answers in place of the usual ones, by the command's first word (`greeting` for the first). */
  answers?: Record<string, string>;
};

export async function mailServer({
  certificate,
  security,
  auth = "PLAIN LOGIN",
  offerStartTls = true,
  injected = "",
  answers = {},
}: MailServerOptions) {
  /** Every command line, and whether it came under TLS. */
  const lines: { line: string; tls: boolean }[] = [];
  const mails: string[] = [];
  const open = new Set<Socket>();
  const context = createSecureContext(certificate);

  function talk(socket: Socket, secure: boolean): void {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    let data: string[] | null = null;
    let login: string[] | null = null;
    const say = (text: string) => socket.write(`${text}\r\n`);
    const listen = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") {
            mails.push(data.join("\r\n"));
            data = null;
            say(answers.message ?? "250 taken");
          } else data.push(line);
          continue;
        }
        lines.push({ line, tls: secure });
        const word = line.split(" ")[0]?.toUpperCase() ?? "";
        const answer = login ? undefined : answers[word];
        if (answer !== undefined) {
          if (answer !== "") say(answer);
        } else if (login) {
          login.push(line);
          if (login.length === 2) {
            login = null;
            say("235 welcome");
          } else say("334 UGFzc3dvcmQ6");
        } else if (word === "EHLO") {
          const offers = [
            !secure && security === "starttls" && offerStartTls ? "STARTTLS" : null,
            auth ? `AUTH ${auth}` : null,
            "8BITMIME",
          ];
          const all = ["mail.example.com", ...offers.filter((o) => o !== null)];
          say(all.map((o, i) => `250${i === all.length - 1 ? " " : "-"}${o}`).join("\r\n"));
        } else if (word === "STARTTLS") {
          socket.write(`220 go on\r\n${injected}`);
          socket.off("data", listen);
          talk(new TLSSocket(socket, { isServer: true, secureContext: context }), true);
          return;
        } else if (line.startsWith("AUTH LOGIN")) {
          login = [];
          say("334 VXNlcm5hbWU6");
        } else if (word === "AUTH") say("235 welcome");
        else if (word === "MAIL" || word === "RCPT") say("250 ok");
        else if (word === "DATA") {
          data = [];
          say("354 go on");
        } else if (word === "QUIT") socket.end("221 bye\r\n");
        else say("502 not known");
      }
    };
    socket.on("data", listen);
    // A socket that was upgraded had its greeting before.
    if (!(secure && security === "starttls")) say(answers.greeting ?? "220 mail.example.com ready");
  }

  const server: Server = security === "tls" ? tlsServer(certificate, (s) => talk(s, true)) : createServer((s) => talk(s, false));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    lines,
    mails,
    /** How many connections are open now. */
    open: () => open.size,
    async close(): Promise<void> {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type MailServer = Awaited<ReturnType<typeof mailServer>>;

/** A mail's headers and its text, decoded. */
export function readMail(raw: string): { headers: Record<string, string>; text: string } {
  const split = raw.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of raw
    .slice(0, split)
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")) {
    const colon = line.indexOf(":");
    headers[line.slice(0, colon)] = line.slice(colon + 2);
  }
  return { headers, text: Buffer.from(raw.slice(split + 4), "base64").toString("utf8") };
}
