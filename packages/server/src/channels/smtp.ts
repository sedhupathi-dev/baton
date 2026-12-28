/**
 * Sends one mail over SMTP. TLS always: from the first byte, or after STARTTLS, and then nothing is said before it's
 * on. The server's certificate is checked. No error repeats what the server said, which can hold an address or a name.
 */
import { randomBytes } from "node:crypto";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { MailSecurity } from "@baton/shared";
import { SendError, sendErrorOf } from "./send-error.ts";

export type Mail = {
  host: string;
  port: number;
  security: MailSecurity;
  user: string | null;
  password: string | null;
  from: string;
  to: readonly string[];
  subject: string;
  text: string;
};

export type SmtpOptions = {
  /** The whole exchange ends after this. */
  signal: AbortSignal;
  /** Certificates to trust instead of the system's; for tests. */
  ca?: string | undefined;
  now?: () => Date;
};

/** A server that sends more than this for one answer isn't a mail server. */
const MAX_REPLY_BYTES = 16 * 1024;

type Reply = { code: number; lines: string[] };

/** Reads one socket's answers. */
function replies(socket: Socket) {
  let buffer = "";
  let failure: Error | null = null;
  let wake = () => {};
  const data = (chunk: Buffer) => {
    buffer += chunk.toString("latin1");
    if (buffer.length > MAX_REPLY_BYTES) {
      failure = new SendError("the mail server's answer is too long");
      socket.destroy();
    }
    wake();
  };
  const error = (e: Error) => {
    failure ??= e;
    wake();
  };
  const close = () => error(new SendError("the mail server closed the connection"));
  socket.on("data", data);
  socket.on("error", error);
  socket.on("close", close);

  return {
    async next(): Promise<Reply> {
      const lines: string[] = [];
      let size = 0;
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/, "");
          buffer = buffer.slice(end + 1);
          size += line.length;
          const m = /^([2-5]\d\d)([ -]|$)(.*)$/.exec(line);
          if (!m || size > MAX_REPLY_BYTES) throw new SendError("the mail server's answer makes no sense");
          lines.push(m[3] ?? "");
          if (m[2] !== "-") return { code: Number(m[1]), lines };
          continue;
        }
        if (failure) throw failure;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    /** Stops reading and forgets what's left: nothing sent in plain text counts once TLS begins. */
    drop(): void {
      socket.off("data", data);
      socket.off("close", close);
      buffer = "";
    },
  };
}

const ascii = (text: string) => /^[\x20-\x7e]*$/.test(text);

/** A header's text: line breaks can't get in, and anything but plain ASCII goes as encoded words (RFC 2047). */
export function headerText(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
  if (ascii(line) && !line.includes("=?") && line.length <= 900) return line;
  const words: string[] = [];
  let part = "";
  for (const c of line) {
    if (Buffer.byteLength(part + c) > 42) {
      words.push(part);
      part = "";
    }
    part += c;
  }
  if (part) words.push(part);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

export function mailData(mail: Pick<Mail, "from" | "to" | "subject" | "text">, now: Date): string {
  const domain = mail.from.slice(mail.from.lastIndexOf("@") + 1);
  const body = Buffer.from(mail.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64");
  return [
    `From: ${headerText(mail.from)}`,
    `To: ${mail.to.map(headerText).join(",\r\n ")}`,
    `Subject: ${headerText(mail.subject)}`,
    `Date: ${now.toUTCString().replace(/GMT$/, "+0000")}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
    "",
    ...(body.match(/.{1,76}/g) ?? []),
  ].join("\r\n");
}

/** A line that starts with a dot gets another one, so none ends the message early. */
export const dotStuff = (data: string) => data.replace(/(^|\r\n)\./g, "$1..");

/** An address as SMTP takes it; nothing that would end the command or start another. */
function path(address: string): string {
  if (/[\s<>\p{Cc}]/u.test(address) || address === "") throw new SendError("a mail address has characters it can't have");
  return `<${address}>`;
}

export async function sendMail(mail: Mail, { signal, ca, now = () => new Date() }: SmtpOptions): Promise<void> {
  const from = path(mail.from);
  const to = mail.to.map(path);
  signal.throwIfAborted();
  const sockets: Socket[] = [];
  const abort = () => {
    for (const s of sockets) s.destroy(new SendError("the mail server didn't answer in time"));
  };
  signal.addEventListener("abort", abort, { once: true });
  /**
   * Every socket gets a listener that stays: one that fails twice (cut off during the TLS handshake, say) would
   * otherwise take the whole process down.
   */
  const kept = <S extends Socket>(socket: S): S => {
    socket.on("error", () => {});
    sockets.push(socket);
    return socket;
  };

  const tls = { rejectUnauthorized: true, ...(ca ? { ca } : {}), ...(isIP(mail.host) ? {} : { servername: mail.host }) };
  const opened = (socket: Socket, event: "connect" | "secureConnect") =>
    new Promise<void>((resolve, reject) => {
      socket.once(event, resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new SendError("the mail server closed the connection")));
    });

  try {
    const server = { host: mail.host, port: mail.port };
    let socket: Socket = kept(mail.security === "tls" ? tlsConnect({ ...server, ...tls }) : netConnect(server));
    await opened(socket, mail.security === "tls" ? "secureConnect" : "connect");
    let read = replies(socket);

    const expect = async (what: string, ...codes: number[]): Promise<Reply> => {
      const reply = await read.next();
      if (!codes.includes(reply.code)) throw new SendError(`the mail server refused ${what} (${reply.code})`);
      return reply;
    };
    const say = (line: string, what: string, ...codes: number[]) => {
      socket.write(`${line}\r\n`);
      return expect(what, ...codes);
    };
    const hello = () => {
      const local = socket.localAddress ?? "127.0.0.1";
      return say(`EHLO [${isIP(local) === 6 ? "IPv6:" : ""}${local}]`, "the greeting", 250);
    };

    await expect("the connection", 220);
    let offered = await hello();
    if (mail.security === "starttls") {
      if (!offered.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new SendError("the mail server offers no TLS (STARTTLS)");
      await say("STARTTLS", "TLS (STARTTLS)", 220);
      read.drop();
      const secure = kept(tlsConnect({ socket, host: mail.host, ...tls }));
      socket = secure;
      await opened(secure, "secureConnect");
      read = replies(secure);
      offered = await hello();
    }

    if (mail.user !== null) {
      const password = mail.password ?? "";
      const base64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      const ways = offered.lines.flatMap((l) => (/^AUTH[ =]/i.test(l) ? l.toUpperCase().split(/[ =]+/).slice(1) : []));
      if (ways.includes("PLAIN")) await say(`AUTH PLAIN ${base64(`\0${mail.user}\0${password}`)}`, "the sign-in", 235);
      else if (ways.includes("LOGIN")) {
        await say("AUTH LOGIN", "the sign-in", 334);
        await say(base64(mail.user), "the sign-in", 334);
        await say(base64(password), "the sign-in", 235);
      } else throw new SendError("the mail server offers no sign-in baton knows (PLAIN or LOGIN)");
    }

    await say(`MAIL FROM:${from}`, "the sender's address", 250);
    for (const address of to) await say(`RCPT TO:${address}`, "a recipient's address", 250, 251);
    await say("DATA", "the message", 354);
    await say(`${dotStuff(mailData(mail, now()))}\r\n.`, "the message", 250);
    // It's accepted; how the goodbye goes doesn't matter.
    socket.end("QUIT\r\n");
    const open = socket;
    setTimeout(() => open.destroy(), 2000).unref();
  } catch (e) {
    for (const s of sockets) s.destroy();
    if (signal.aborted) throw new SendError("the mail server didn't answer in time");
    throw sendErrorOf(e, "the mail server");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
