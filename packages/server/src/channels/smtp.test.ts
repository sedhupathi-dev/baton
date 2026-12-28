import { createServer, type Socket } from "node:net";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type Certificate,
  type MailServer,
  type MailServerOptions,
  mailServer,
  readMail,
  testCertificate,
} from "../testing/mail-server.ts";
import { dotStuff, headerText, type Mail, sendMail } from "./smtp.ts";

let certificate: Certificate;
let other: Certificate;
const servers: MailServer[] = [];

beforeAll(async () => {
  certificate = await testCertificate();
  other = await testCertificate("other.example.com");
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function serve(options: Partial<MailServerOptions> = {}): Promise<MailServer> {
  const server = await mailServer({ certificate, security: "starttls", ...options });
  servers.push(server);
  return server;
}

const mail = (port: number, more: Partial<Mail> = {}): Mail => ({
  host: "127.0.0.1",
  port,
  security: "starttls",
  user: "baton",
  password: "mail-password-1",
  from: "baton@example.com",
  to: ["team@example.com", "second@example.com"],
  subject: "Baton: upload-listing failed",
  text: "upload-listing failed\n.a line that starts with a dot\n",
  ...more,
});
/** `ca` null: only the system's certificates are trusted. */
const send = (m: Mail, ca: string | null = certificate.cert, ms = 3000) =>
  sendMail(m, { ca: ca ?? undefined, signal: AbortSignal.timeout(ms) });
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("sending a mail", () => {
  it.each(["starttls", "tls"] as const)("goes over TLS (%s), signed in, to every recipient", async (security) => {
    const server = await serve({ security });
    await send(mail(server.port, { security }));
    const said = server.lines.map((l) => l.line);
    expect(said).toContain(`AUTH PLAIN ${b64("\0baton\0mail-password-1")}`);
    expect(said).toContain("MAIL FROM:<baton@example.com>");
    expect(said).toContain("RCPT TO:<team@example.com>");
    expect(said).toContain("RCPT TO:<second@example.com>");
    const { headers, text } = readMail(server.mails[0] as string);
    expect(headers).toMatchObject({
      From: "baton@example.com",
      To: "team@example.com, second@example.com",
      Subject: "Baton: upload-listing failed",
    });
    expect(text).toContain("\r\n.a line that starts with a dot\r\n");
    // In the clear: the greeting and the call for TLS, nothing else.
    const clear = server.lines.filter((l) => !l.tls).map((l) => l.line.split(" ")[0]);
    expect(clear).toEqual(security === "starttls" ? ["EHLO", "STARTTLS"] : []);
  });

  it("signs in with LOGIN where PLAIN isn't offered", async () => {
    const server = await serve({ auth: "LOGIN" });
    await send(mail(server.port));
    const said = server.lines.map((l) => l.line);
    expect(said).toEqual(expect.arrayContaining(["AUTH LOGIN", b64("baton"), b64("mail-password-1")]));
  });

  it("sends without signing in when there's no user", async () => {
    const server = await serve({ auth: "" });
    await send(mail(server.port, { user: null, password: null }));
    expect(server.lines.some((l) => l.line.startsWith("AUTH"))).toBe(false);
    expect(server.mails).toHaveLength(1);
  });

  it("never goes on without TLS", async () => {
    const server = await serve({ offerStartTls: false });
    await expect(send(mail(server.port))).rejects.toThrow("offers no TLS");
    expect(server.lines.map((l) => l.line.split(" ")[0])).toEqual(["EHLO"]);
    const refusing = await serve({ answers: { STARTTLS: "454 not now" } });
    await expect(send(mail(refusing.port))).rejects.toThrow("refused TLS (STARTTLS) (454)");
    expect(refusing.lines.some((l) => l.line.startsWith("AUTH"))).toBe(false);
  });

  it("forgets what came in the clear after the answer to STARTTLS", async () => {
    // Taken for the answer to the next EHLO, these would hide that the server offers LOGIN only.
    const server = await serve({ auth: "LOGIN", injected: "250-attacker\r\n250 AUTH PLAIN\r\n" });
    await send(mail(server.port));
    expect(server.lines.some((l) => l.line.startsWith("AUTH PLAIN"))).toBe(false);
    expect(server.lines.map((l) => l.line)).toContain("AUTH LOGIN");
  });

  it.each(["starttls", "tls"] as const)("checks the certificate (%s)", async (security) => {
    const unknown = await serve({ security });
    await expect(send(mail(unknown.port, { security }), null)).rejects.toThrow("DEPTH_ZERO_SELF_SIGNED_CERT");
    const wrongName = await serve({ security, certificate: other });
    await expect(send(mail(wrongName.port, { security }), other.cert)).rejects.toThrow("ERR_TLS_CERT_ALTNAME_INVALID");
    for (const server of [unknown, wrongName]) expect(server.lines.some((l) => l.line.startsWith("AUTH"))).toBe(false);
  });

  it("gives up on a server that hangs, at any point, and leaves no connection", async () => {
    for (const word of ["greeting", "EHLO", "AUTH", "DATA"]) {
      const server = await serve({ answers: { [word]: word === "greeting" ? "220-" : "" } });
      const started = Date.now();
      await expect(send(mail(server.port), certificate.cert, 500)).rejects.toThrow("didn't answer in time");
      expect(Date.now() - started).toBeLessThan(2500);
      await expect.poll(() => server.open()).toBe(0);
    }
  });

  it("gives up on an answer that never ends", async () => {
    const endless = createServer((s) => {
      s.on("error", () => {});
      s.write("220-x\r\n".repeat(10_000));
    });
    await new Promise<void>((resolve) => endless.listen(0, "127.0.0.1", resolve));
    const { port } = endless.address() as { port: number };
    await expect(send(mail(port))).rejects.toThrow(/too long|makes no sense/);
    await new Promise<void>((resolve) => endless.close(() => resolve()));
  });

  it("says what was refused, without the server's words or any address", async () => {
    const server = await serve({ answers: { AUTH: "535 no such user baton with mail-password-1" } });
    const error = await send(mail(server.port)).catch((e: Error) => e.message);
    expect(error).toBe("the mail server refused the sign-in (535)");
    const gone = await serve();
    await gone.close();
    expect(await send(mail(gone.port)).catch((e: Error) => e.message)).toBe("couldn't reach the mail server (ECONNREFUSED)");
  });

  it("refuses an address that would add a command", async () => {
    const server = await serve();
    await expect(send(mail(server.port, { to: ["a@example.com>\r\nRCPT TO:<b@example.com"] }))).rejects.toThrow("characters");
    expect(server.lines).toHaveLength(0);
  });

  it("keeps line breaks out of headers, and encodes what isn't ASCII", () => {
    expect(headerText("x\r\nBcc: a@example.com")).toBe("x Bcc: a@example.com");
    expect(headerText("=?UTF-8?B?eA==?=")).not.toBe("=?UTF-8?B?eA==?=");
    const long = headerText("é".repeat(100));
    expect(long.split("\r\n ").every((w) => w.length <= 75 && w.startsWith("=?UTF-8?B?"))).toBe(true);
  });

  it("doubles a dot that starts a line", () => {
    expect(dotStuff(".a\r\nb.\r\n.\r\n..c")).toBe("..a\r\nb.\r\n..\r\n...c");
  });

  /** Says go ahead to STARTTLS, then nothing: the handshake never gets an answer. */
  async function mute() {
    const open = new Set<Socket>();
    let asked = false;
    const server = createServer((s) => {
      open.add(s);
      s.on("error", () => {});
      s.on("close", () => open.delete(s));
      s.on("data", (c: Buffer) => {
        if (c.toString().startsWith("EHLO")) s.write("250-mail.example.com\r\n250 STARTTLS\r\n");
        else if (c.toString().startsWith("STARTTLS")) {
          s.write("220 go\r\n");
          asked = true;
        }
      });
      s.write("220 ready\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
      port,
      open: () => open.size,
      asked: () => asked,
      async close() {
        for (const s of open) s.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it.each(["its time is up", "the server stops"])("survives a silent TLS handshake when %s", async (why) => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("uncaughtException", note);
    const server = await mute();
    try {
      const stop = new AbortController();
      const signal = why === "its time is up" ? AbortSignal.timeout(500) : stop.signal;
      const sending = sendMail(mail(server.port), { ca: certificate.cert, signal });
      const failed = expect(sending).rejects.toThrow("didn't answer in time");
      if (why === "the server stops") {
        await expect.poll(server.asked).toBe(true);
        // Well into the handshake.
        await new Promise((r) => setTimeout(r, 100));
        stop.abort();
      }
      await failed;
      await expect.poll(server.open).toBe(0);
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", note);
      await server.close();
    }
  });
});
