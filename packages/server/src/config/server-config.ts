import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { parseRange } from "../http/network.ts";

const Range = z.string().refine((v) => parseRange(v) !== null, "use an IP address or a CIDR range, e.g. 127.0.0.1 or 10.0.0.0/8");

/** An http or https address without a path; kept as its origin (`https://baton.example.com`). */
const PublicUrl = z
  .url({ protocol: /^https?$/, abort: true })
  .refine((v) => {
    const u = new URL(v);
    return u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password;
  }, "use only the scheme, name and port, e.g. https://baton.example.com")
  .transform((v) => new URL(v).origin);

/**
 * Where the server listens (set by `baton init`; flags and env override it at start), and who is in front of it
 * (set by editing the file: not in the web UI, so that nobody who is signed in can change it).
 */
export const ServerConfig = z.strictObject({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.int().min(1).max(65_535).default(4700),
  /** Reverse proxies whose X-Forwarded-* headers are believed: exact addresses or CIDR ranges. */
  trustedProxies: z.array(Range).optional(),
  /** The address people use, e.g. `https://baton.example.com`. */
  publicUrl: PublicUrl.optional(),
});
export type ServerConfig = z.infer<typeof ServerConfig>;

export async function readServerConfig(path: string): Promise<ServerConfig | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const parsed = ServerConfig.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} is not a valid baton server config: ${parsed.error.message}`);
  return parsed.data;
}

export async function writeServerConfig(path: string, config: ServerConfig): Promise<void> {
  await writeFile(path, `${JSON.stringify(ServerConfig.parse(config), null, 2)}\n`, { mode: 0o600 });
}
