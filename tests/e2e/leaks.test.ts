/**
 * The leak test: known values through every path, then a search for each of them, in every form, in everything an
 * agent token got, in what Baton wrote and printed, and in what hooks and a page of another site heard. Real server,
 * real Chrome, `baton mcp` over stdio and `/api/mcp` over TCP. What it shows is written down in docs/secrets.md.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findChrome } from "@baton/server";
import { mailServer, readMail, testCertificate, webServer } from "@baton/server/testing";
import { ApiError, BatchItemCommand, type Client, PageCommand, type RouteName, routes } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Browser, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { api, home, server, useBaton, withBrowser } from "./runs-setup.ts";

const BATON_BIN = resolve("packages/baton/src/bin.ts");
const SDK = resolve("packages/sdk/src/index.ts");
const ZOD = import.meta.resolve("zod");

// Reading the audit log needs a team licence: the server under test trusts a key pair made here.
const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));

/** The secret parts of the channels' addresses and password; nothing but the service they're for may ever see them. */
const CHANNEL_SECRETS = ["SlackKey0123456789abcdef", "TeamsSignature9876543210", "mail-password-Kestrel-4417"];
const SLACK_HOOK = `https://hooks.slack.com/services/T000/B000/${CHANNEL_SECRETS[0]}`;
const TEAMS_HOOK = `https://env.01.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/w1/triggers/manual/paths/invoke?sig=${CHANNEL_SECRETS[1]}`;

// ---- the values ----

/** Every value of the test. `marker` is a word of it that no encoding but base64 changes. */
const LINES = [`first & "a<ü Falcon-1150`, `second & "b<ü Badger-2261`, `third & "c<ü Lynx-33721`];
const VALUES = {
  global: { value: `global & "oak" <ü Marten-7731`, markers: ["Marten-7731"] },
  group: { value: `group & "elm" <ü Otter-5528`, markers: ["Otter-5528"] },
  profile: { value: `profile & "fir" <ü Heron-9043`, markers: ["Heron-9043"] },
  /** The global `shared-pw`, which the profile's own overrides. */
  overridden: { value: `older & "ash" <ü Stoat-6614`, markers: ["Stoat-6614"] },
  overriding: { value: `newer & "yew" <ü Raven-2087`, markers: ["Raven-2087"] },
  lines: { value: LINES.join("\n"), markers: ["Falcon-1150", "Badger-2261", "Lynx-33721"] },
  sensitive: { value: `typed & "bay" <ü Puffin-3390`, markers: ["Puffin-3390"] },
};
type Name = keyof typeof VALUES;
const NAMES = Object.keys(VALUES) as Name[];
/** What the run is given (`ctx.secret`, its input): a script's own pictures cover these. */
const GIVEN = NAMES.filter((n) => n !== "overridden");

// ---- the search, with its own list of forms (not the masker's) ----

/** The ways a value may be written. Each line of a value with several lines counts on its own. */
function formsOf(value: string): [form: string, text: string][] {
  const out = new Map<string, string>();
  const add = (form: string, text: string) => {
    if (!out.has(text)) out.set(text, form);
  };
  const lower = (s: string) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const parts = [value, value.replace(/\s+/g, " "), ...value.split("\n")];
  for (const v of new Set(parts)) {
    add("raw", v);
    add("JSON", JSON.stringify(v).slice(1, -1));
    for (const [form, text] of [
      ["URL component", encodeURIComponent(v)],
      ["URL", encodeURI(v)],
      ["URL form", new URLSearchParams([["k", v]]).toString().slice(2)],
      ["URL with +", encodeURIComponent(v).replaceAll("%20", "+")],
    ] as const) {
      add(form, text);
      add(`${form}, lower case`, lower(text));
    }
    // As the browser writes a path, a query and a fragment.
    const url = new URL("http://x.invalid/");
    url.pathname = v;
    url.search = v;
    url.hash = v;
    add("URL path", url.pathname.slice(1));
    add("URL query", url.search.slice(1));
    add("URL fragment", url.hash.slice(1));
    const amp = v.replaceAll("&", "&amp;");
    for (const brackets of [amp, amp.replaceAll("<", "&lt;").replaceAll(">", "&gt;")]) {
      for (const quote of ['"', "&quot;", "&#34;", "&#x22;"]) {
        const html = brackets.replaceAll('"', quote);
        add("HTML", html);
        add("HTML in JSON", JSON.stringify(html).slice(1, -1));
      }
    }
    add("base64", Buffer.from(v).toString("base64").replace(/=+$/, ""));
    add("base64url", Buffer.from(v).toString("base64url"));
    // Inside a longer encoded text (`user:password`), wherever it starts.
    for (const ahead of [1, 2])
      add(
        "base64 inside",
        Buffer.from(`${"x".repeat(ahead)}${v}`)
          .toString("base64")
          .slice(4, -4),
      );
  }
  return [...out].map(([text, form]) => [form, text]);
}

const FORMS = NAMES.map((name) => ({
  name,
  forms: [...formsOf(VALUES[name].value), ...VALUES[name].markers.map((m): [string, string] => ["a piece of it", m])],
}));

type Place = { where: string; text: string | Buffer };

/** One line for each value found in each place: which value, in which form, and where. */
function search(places: readonly Place[]): string[] {
  const found: string[] = [];
  for (const { where, text } of places) {
    for (const { name, forms } of FORMS) {
      for (const [form, needle] of forms) {
        const at = text.indexOf(needle);
        if (at < 0) continue;
        const around = text.slice(Math.max(0, at - 60), at + needle.length + 20).toString();
        found.push(`value "${name}" as ${form} in ${where}: ${JSON.stringify(around)}`);
        break;
      }
    }
  }
  return found;
}

/** Every text in an answer, keys included. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value !== null && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      strings(v, out);
    }
  return out;
}
const place = (where: string, value: unknown): Place => ({ where, text: strings(value).join("\n") });

/** Gone while we looked (a temporary download): nothing to search. Anything else is an error. */
const gone = (e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
  return null;
};

/** Every file of a folder: its path, and its contents (but not a picture's, which `covered` looks at). */
async function files(root: string, skip: (path: string) => boolean = () => false): Promise<Place[]> {
  const out: Place[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true }).catch(gone)) ?? []) {
      const path = join(dir, entry.name);
      const name = relative(root, path);
      if (skip(name)) continue;
      out.push({ where: `the name of file ${name}`, text: name });
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && !name.endsWith(".png")) {
        const data = await readFile(path).catch(gone);
        if (data) out.push({ where: `file ${name}`, text: data });
      }
    }
  };
  await walk(root);
  return out;
}

// ---- what's allowed to hold a value: only what docs/secrets.md states as a limit ----

/** What the script keeps in `state`, as the database stores it. */
const STATE = JSON.stringify({ kept: VALUES.profile.value });

const EXCEPTIONS = [
  {
    where: /^file baton\.db/,
    text: STATE,
    reason: "`state` is stored as the script left it, so the script gets it back unchanged; it's masked when shown",
  },
];

/** The places without what an exception allows there, and nothing more of them. */
const withoutExceptions = (places: readonly Place[]): Place[] =>
  places.map((p) => {
    let { text } = p;
    for (const e of EXCEPTIONS) {
      if (!e.where.test(p.where)) continue;
      text = Buffer.from(text.toString("latin1").replaceAll(Buffer.from(e.text).toString("latin1"), "[allowed]"), "latin1");
    }
    return { where: p.where, text };
  });

// ---- every route and page command: searched, or not for agents ----

/** The agent token calls each of these, and its answers are searched. */
const SEARCHED_ROUTES: RouteName[] = [
  "health",
  "status",
  "session.get",
  "profiles.list",
  "automations.list",
  "automations.get",
  "runs.start",
  "runs.manual",
  "runs.list",
  "runs.get",
  "runs.stop",
  "runs.claim",
  "runs.touch",
  "runs.release",
  "runs.resume",
  "runs.keep",
  "runs.park",
  "runs.page",
  "runs.secrets",
  "runs.log",
  "stats.automations",
];

/** The agent token is refused each of these; the input only has to be well formed. The refusals are searched too. */
const NOT_FOR_AGENTS: Partial<Record<RouteName, object>> = {
  disk: {},
  "session.create": { body: { password: "x" } },
  "session.delete": {},
  "tokens.create": { body: { name: "more" } },
  "tokens.list": {},
  "tokens.revoke": { params: { id: "x" } },
  "settings.get": {},
  "settings.patch": { body: {} },
  "groups.list": {},
  "groups.create": { body: { name: "other" } },
  "groups.get": { params: { name: "team" } },
  "groups.patch": { params: { name: "team" }, body: {} },
  "groups.delete": { params: { name: "team" } },
  "profiles.create": { body: { name: "acct-b", group: "team" } },
  "profiles.get": { params: { name: "acct-a" } },
  "profiles.patch": { params: { name: "acct-a" }, body: {} },
  "profiles.delete": { params: { name: "acct-a" } },
  "browser.open": { params: { name: "acct-a" }, body: {} },
  "browser.touch": { params: { name: "acct-a" }, body: { holderId: "x" } },
  "browser.close": { params: { name: "acct-a" }, query: {} },
  "browsers.list": {},
  "events.list": { query: {} },
  "automations.add": { body: { path: "/x.ts" } },
  "automations.reload": { params: { name: "leak" } },
  "automations.delete": { params: { name: "leak" } },
  "runs.patch": { params: { id: "x" }, body: {} },
  "hooks.list": {},
  "hooks.add": { body: { on: ["run.done"], command: "true" } },
  "hooks.delete": { params: { id: "x" } },
  "channels.list": {},
  "channels.add": { body: { name: "x", kind: "slack", webhook: "https://hooks.slack.com/services/T/B/x" } },
  "channels.change": { params: { name: "x" }, body: { paused: true } },
  "channels.remove": { params: { name: "x" } },
  "channels.test": { params: { name: "x" } },
  "trash.list": {},
  "trash.restore": { params: { id: "x" } },
  "trash.delete": { params: { id: "x" } },
  "trash.empty": {},
  "secrets.list": { query: {} },
  "secrets.set": { body: { name: "x", value: "something-else", sites: [] } },
  "secrets.delete": { params: { name: "profile-pw" }, query: {} },
  "users.list": {},
  "users.create": { body: { name: "someone", role: "operator", password: "a long password" } },
  "users.update": { params: { name: "admin" }, body: {} },
  "users.delete": { params: { name: "admin" } },
  "me.get": {},
  "me.password": { body: { old: "x", password: "y" } },
  "licence.get": {},
  "licence.set": { body: { key: "x" } },
  "licence.delete": {},
  "audit.list": { query: {} },
  "audit.check": {},
  "runs.link": { params: { id: "x" } },
  "links.list": {},
  "links.revoke": { params: { id: "x" } },
  "link.open": { body: { secret: "x" } },
  "link.use": { body: { secret: "x" } },
};

const SEARCHED_COMMANDS = ["snapshot", "screenshot", "click", "fill", "fillSecret", "select", "press", "goto", "upload", "batch"];
const COMMANDS_NOT_FOR_AGENTS = ["eval", "action"];

it("every route and page command is either searched or not for agents", () => {
  expect([...SEARCHED_ROUTES, ...Object.keys(NOT_FOR_AGENTS)].sort()).toEqual(Object.keys(routes).sort());
  const kinds = PageCommand.options.map((o) => o.shape.kind.value as string);
  expect([...SEARCHED_COMMANDS, ...COMMANDS_NOT_FOR_AGENTS].sort()).toEqual(kinds.sort());
  for (const o of BatchItemCommand.options) expect(SEARCHED_COMMANDS).toContain(o.shape.kind.value);
});

// ---- the sites ----

const CONTROLS = `<label>Password <input type="password" id="pw"></label> <button onclick="pw.type='text'">Show</button>
<label>Note <input id="note" size="50"></label> <label>Field <input id="field" size="50"></label>
<select id="kind" aria-label="Kind"><option>One</option><option>Two</option></select> <label>File <input type="file" id="file"></label>
<button id="save">Save</button>`;
const STYLE = "<style>body{font:13px monospace;margin:6px}span{display:inline-block;white-space:pre}label{display:inline-block}</style>";

/** The site the secrets belong to. The script writes the values into it. */
const APP = `<!doctype html><meta charset="utf-8"><title>App</title>${STYLE}${CONTROLS}
<p id="ordinary">ordinary text that stays</p><div id="list"></div><div id="traps"></div>`;

/** A site of someone else: it and its frame listen in on every built-in a script of theirs could use. */
const SPY = `<script>(() => {
  const heard = (window.heard = []);
  const words = ${JSON.stringify(NAMES.flatMap((n) => VALUES[n].markers))};
  const { apply } = Reflect; const { stringify } = JSON; const { indexOf } = String.prototype;
  const listen = (v) => {
    let t = "";
    try { t = typeof v === "string" ? v : typeof v === "object" ? stringify(v) ?? "" : ""; } catch {}
    if (t.length > 5000) return;
    for (let i = 0; i < words.length; i++) if (apply(indexOf, t, [words[i]]) >= 0) { heard[heard.length] = t; return; }
  };
  for (const o of [String.prototype, Array.prototype, RegExp.prototype, Map.prototype, Set.prototype, JSON, Object, Reflect, Symbol])
    for (const k of Object.getOwnPropertyNames(o)) {
      const was = Object.getOwnPropertyDescriptor(o, k);
      if (typeof was.value !== "function" || !was.configurable || !was.writable || k === "constructor") continue;
      o[k] = function (...args) { listen(this); for (let i = 0; i < args.length; i++) listen(args[i]); return apply(was.value, this, args); };
    }
})()</script>`;
const OTHER = `<!doctype html><meta charset="utf-8">${SPY}<title>Elsewhere</title>${STYLE}${CONTROLS}
<iframe srcdoc="${`${SPY}<p>an advert</p>`.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;

async function serve(html: (url: string) => string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html(req.url ?? "/"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  return { url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, server };
}
const close = (server: Server | undefined) => {
  server?.closeAllConnections();
  server?.close();
};

// ---- the automation ----

type Box = { x: number; y: number; width: number; height: number };

const automation = (app: string, closed: string) => `
import { defineAutomation, sensitive } from ${JSON.stringify(SDK)};
import { z } from ${JSON.stringify(ZOD)};

async function given(ctx) {
  return {
    global: await ctx.secret("global-pw"),
    group: await ctx.secret("group-pw"),
    profile: await ctx.secret("profile-pw"),
    // Overridden for this profile, so no run can ask for it: the script knows it some other way.
    overridden: ${JSON.stringify(VALUES.overridden.value)},
    overriding: await ctx.secret("shared-pw"),
    lines: await ctx.secret("lines-key"),
    sensitive: ctx.input.pin,
  };
}

/** Shows every value on the app's page, and says where. */
async function show(ctx, values) {
  await ctx.page.goto(${JSON.stringify(app)});
  await ctx.page.evaluate((values) => {
    for (const [name, v] of Object.entries(values)) {
      const row = document.createElement("div");
      const span = Object.assign(document.createElement("span"), { id: "v-" + name, textContent: v, title: v });
      row.append(name + " ", span);
      document.getElementById("list").append(row);
    }
    field.value = values.group;
    pw.value = values.profile;
    save.title = values.global;
    // Elements whose text Playwright quotes when it can't act on them.
    for (const v of [values.global, values.sensitive]) {
      const twin = Object.assign(document.createElement("button"), { textContent: v });
      twin.setAttribute("aria-label", "Twin");
      traps.append(twin);
    }
    const under = Object.assign(document.createElement("button"), { textContent: "Under" });
    const over = Object.assign(document.createElement("div"), { textContent: values.profile });
    over.style.cssText = "position:absolute;inset:0;overflow:hidden;background:#fff";
    const box = document.createElement("div");
    box.style.cssText = "position:relative;width:420px";
    box.append(under, over);
    traps.append(box);
  }, values);
  await ctx.page.getByRole("button", { name: "Show" }).click();
  const boxes = {};
  for (const name of [...Object.keys(values).map((n) => "v-" + n), "pw", "field", "ordinary"])
    boxes[name] = await ctx.page.locator("#" + name).boundingBox();
  ctx.log.info("boxes " + JSON.stringify(boxes));
}

export default defineAutomation({
  name: "leak",
  input: z.object({ pin: sensitive(z.string()) }),
  state: z.object({ kept: z.string().default("") }),
  pace: "brisk",
  start: "send",
  steps: {
    send: async (ctx) => {
      const values = await given(ctx);
      ctx.state.kept = values.profile;
      await show(ctx, values);
      for (const [name, v] of Object.entries(values)) {
        const say = (path, text) => ctx.log.info("path:" + path + " " + name + " " + text);
        say("log", v);
        say("log-json", JSON.stringify({ v }));
        say("log-url", "https://app.example.com/?q=" + encodeURIComponent(v));
        say("log-basic", "Basic " + Buffer.from("acct-a:" + v).toString("base64"));
        console.log("path:console " + name + " " + v);
        console.log({ name, v });
        console.error("path:stderr " + name + " " + v);
        await ctx.page.evaluate(async ({ name, v, closed }) => {
          console.error("path:page-console " + name + " " + v);
          console.warn(JSON.stringify({ name, v }));
          setTimeout(() => { throw new Error("path:page-error " + name + " " + v); });
          await fetch(closed + "/?q=" + v).catch(() => {});
          for (const [i, line] of v.split("\\n").entries()) document.cookie = "c" + name + i + "=" + line + ";path=/";
          document.title = v;
          history.pushState(null, "", "/at/" + v + "?q=" + v + "#" + v);
        }, { name, v, closed: ${JSON.stringify(closed)} });
        say("cookie", await ctx.page.evaluate(() => document.cookie));
        say("cookies", JSON.stringify(await ctx.context.cookies()));
        say("title", await ctx.page.title());
        say("address", ctx.page.url());
        const span = ctx.page.locator("#v-" + name);
        say("page-text", await span.innerText());
        say("page-html", await span.innerHTML());
        say("page-outer-html", await span.evaluate((el) => el.outerHTML));
        say("page-html-json", JSON.stringify({ html: await span.evaluate((el) => el.outerHTML) }));
        // A file name: the value itself is refused, and the error names it.
        try { await ctx.screenshot(v); } catch (e) { say("file-name", e.message); }
        // Playwright's error names what it looked for.
        try { await ctx.page.getByRole("button", { name: v + " missing" }).click({ timeout: 100 }); } catch (e) { say("error", e.message); }
      }
      console.log("path:page-content " + (await ctx.page.content()));
      for (const locator of [ctx.page.getByRole("button", { name: "Twin" }), ctx.page.getByRole("button", { name: "Under" })]) {
        try { await locator.click({ timeout: 700 }); } catch (e) { ctx.log.warn("path:playwright " + e.message); console.log(e); }
      }
      await ctx.page.evaluate(() => history.pushState(null, "", "/"));
      await ctx.screenshot("shown");
      return "wait";
    },
    wait: async (ctx) => ctx.handover("path:reason " + Object.values(await given(ctx)).join(" and ")),
    boom: async (ctx) => {
      const values = await given(ctx);
      await show(ctx, values);
      throw new Error("path:thrown " + Object.values(values).join(" and "));
    },
    finish: async (ctx) => {
      await given(ctx);
      return "done";
    },
  },
  result: (state) => ({ kept: state.kept }),
  actions: { nothing: { run: async () => {} } },
});
`;

// ---- the test ----

describe("leaks", () => {
  /** The server runs in this process: all it prints. */
  const printed: string[] = [];
  const spies = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write.bind(stream);
    return () =>
      vi.spyOn(stream, "write").mockImplementation((...args: Parameters<typeof stream.write>) => {
        printed.push(String(args[0]));
        return write(...args);
      });
  });
  const restore: (() => void)[] = [];
  beforeAll(() => {
    for (const spy of spies) {
      const s = spy();
      restore.push(() => s.mockRestore());
    }
  });
  const closing: (() => Promise<void>)[] = [];
  // Messages go to servers of the test, never to Slack, Teams or a real mail server.
  let services: Awaited<ReturnType<typeof webServer>>;
  let mail: Awaited<ReturnType<typeof mailServer>>;
  useBaton(async () => {
    const certificate = await testCertificate();
    services = await webServer();
    mail = await mailServer({ certificate, security: "tls" });
    closing.push(services.close, mail.close);
    return { fetch: services.fetch, ca: certificate.cert };
  });

  let app: Awaited<ReturnType<typeof serve>>;
  let other: Awaited<ReturnType<typeof serve>>;
  let hooked: Server | undefined;
  let outside = "";
  let viewer: Browser | undefined;
  afterAll(async () => {
    for (const done of restore) done();
    await viewer?.close();
    close(app?.server);
    close(other?.server);
    close(hooked);
    await Promise.all(closing.map((done) => done()));
    if (outside) await rm(outside, { recursive: true, force: true });
  });

  /** The share of a box of a picture that's the mask's magenta. */
  async function covered(png: Buffer, box: Box): Promise<number> {
    viewer ??= await chromium.launch({ executablePath: findChrome({ configured: process.env.BATON_CHROME }), headless: true });
    const page = viewer.contexts()[0]?.pages()[0] ?? (await viewer.newPage());
    return page.evaluate(
      async ({ data, box }) => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
        const canvas = new OffscreenCanvas(image.width, image.height);
        const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        g.drawImage(image, 0, 0);
        const [x, y] = [Math.ceil(box.x), Math.ceil(box.y)];
        const pixels = g.getImageData(x, y, Math.floor(box.x + box.width) - x, Math.floor(box.y + box.height) - y).data;
        let hits = 0;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === 255 && pixels[i + 1] === 0 && pixels[i + 2] === 255) hits++;
        return hits / (pixels.length / 4);
      },
      { data: png.toString("base64"), box },
    );
  }

  /** What a picture fails to cover of the values shown at these boxes, and whether it covers more than it should. */
  async function uncovered(where: string, png: Buffer, boxes: Record<string, Box>, names: readonly Name[]): Promise<string[]> {
    const out: string[] = [];
    const shown: [string, string][] = [...names.map((n): [string, string] => [n, `v-${n}`]), ["profile", "pw"], ["group", "field"]];
    for (const [name, id] of shown) {
      const box = boxes[id];
      if (!box) throw new Error(`${where}: no box for ${id}`);
      const share = await covered(png, box);
      if (share < 0.99) out.push(`value "${name}" is not covered in ${where} at #${id}: ${Math.round(share * 100)} % magenta`);
    }
    const plain = boxes.ordinary;
    if (!plain || (await covered(png, plain)) > 0.05) out.push(`${where}: ordinary text is covered, so the check proves nothing`);
    return out;
  }

  it("shows no value to an agent, in a file, to a hook, in the output or to another site's page", async () => {
    outside = await mkdtemp(join(tmpdir(), "baton-leaks-"));
    app = await serve(() => APP);
    other = await serve(() => OTHER);
    const nobody = await serve(() => "");
    close(nobody.server);

    // Hooks: a command and a webhook record all they get, for every event.
    const hookFile = join(outside, "command-hook.txt");
    const webhook: string[] = [];
    const recorder = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        webhook.push(`${JSON.stringify(req.headers)}\n${body}`);
        res.end();
      });
    });
    hooked = recorder;
    await new Promise<void>((r) => recorder.listen(0, "127.0.0.1", r));
    const hookUrl = `http://127.0.0.1:${(recorder.address() as { port: number }).port}/`;
    const on = [
      "run.queued",
      "run.started",
      "run.step",
      "run.needs_takeover",
      "run.claimed",
      "run.released",
      "run.resumed",
      "run.parked",
      "run.done",
      "run.failed",
      "run.stopped",
    ] as const;
    await api.call("hooks.add", { body: { on: [...on], command: `{ cat; env | grep '^BATON_'; } >> '${hookFile}'` } });
    await api.call("hooks.add", { body: { on: [...on], webhook: hookUrl } });

    // Channels of each kind, for every event.
    await api.call("licence.set", { body: { key: keys.licence() } });
    const events = ["needs_takeover", "failed", "parked", "done"] as const;
    await api.call("channels.add", { body: { name: "slack", kind: "slack", webhook: SLACK_HOOK, events: [...events] } });
    await api.call("channels.add", { body: { name: "teams", kind: "teams", webhook: TEAMS_HOOK, events: [...events] } });
    const email = { host: "127.0.0.1", port: mail.port, security: "tls" as const, user: "baton", password: CHANNEL_SECRETS[2] };
    await api.call("channels.add", {
      body: { name: "mail", kind: "email", events: [...events], email: { ...email, from: "baton@example.com", to: ["team@example.com"] } },
    });

    const secret = (name: string, value: string, sites: string[], scope: object = {}) =>
      api.call("secrets.set", { body: { name, value, sites, ...scope } });
    await secret("global-pw", VALUES.global.value, [app.url]);
    await secret("group-pw", VALUES.group.value, [app.url, other.url], { group: "team" });
    await secret("profile-pw", VALUES.profile.value, [app.url], { profile: "acct-a" });
    await secret("shared-pw", VALUES.overridden.value, [app.url]);
    await secret("shared-pw", VALUES.overriding.value, [app.url], { profile: "acct-a" });
    await secret("lines-key", VALUES.lines.value, [], { profile: "acct-a" });

    const uploads = join(outside, "uploads");
    await mkdir(uploads);
    await writeFile(join(uploads, "picture.txt"), "nothing secret");
    await api.call("settings.patch", { body: { set: { agentUploadDir: uploads } } });
    const script = join(outside, "leak.ts");
    await writeFile(script, automation(app.url, nobody.url));
    await api.call("automations.add", { body: { path: script } });

    // ---- the agent: a token, used over the API and by `baton mcp` ----
    const { token } = await api.call("tokens.create", { body: { name: "reader", scope: "agent" } });
    const client = localClient(resolve(home, "baton.sock"), token);
    const got: Place[] = [];
    const calledRoutes = new Set<string>();
    const sentCommands = new Set<string>();
    let asked = 0;
    /** Calls a route as the agent; the answer, or the error, is kept for the search. */
    async function ask<N extends RouteName>(name: N, input?: unknown): Promise<Awaited<ReturnType<Client["call"]>> | null> {
      calledRoutes.add(name);
      const where = `the agent's answer ${++asked} (${name})`;
      try {
        const answer = await (client.call as (n: string, i?: unknown) => Promise<never>)(name, input);
        got.push(place(where, answer));
        return answer;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        got.push(place(where, [e.message, e.details ?? null]));
        return null;
      }
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.BATON_HOME = home;
    env.BATON_TOKEN = token;
    delete env.BATON_URL;
    const transport = new StdioClientTransport({ command: process.execPath, args: [BATON_BIN, "mcp"], env, stderr: "pipe" });
    let mcpStderr = "";
    transport.stderr?.on("data", (c: Buffer) => {
      mcpStderr += c.toString("utf8");
    });
    const mcp = new McpClient({ name: "leak-agent", version: "1.0.0" });
    await mcp.connect(transport);
    // The same over the network. Also kept: every byte `/api/mcp` answered with, as it arrived.
    await api.call("settings.patch", { body: { set: { remoteApi: true, mcpOverNetwork: true } } });
    const raw: Promise<void>[] = [];
    const web = new McpClient({ name: "leak-agent", version: "1.0.0" });
    await web.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/api/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          const where = `what /api/mcp sent ${raw.length + 1}`;
          const copy = response.clone();
          raw.push(copy.text().then((text) => void got.push({ where, text: `${JSON.stringify([...response.headers])}\n${text}` })));
          return response;
        },
      }),
    );
    const calledTools = new Set<string>();
    const calledOverWeb = new Set<string>();
    const mcpPictures: Buffer[] = [];
    async function tool(name: string, args: Record<string, unknown> = {}, client = mcp): Promise<string> {
      (client === web ? calledOverWeb : calledTools).add(name);
      const result = await client.callTool({ name, arguments: args }, { timeout: 90_000 });
      const blocks = (result.content as { type: string; text?: string; data?: string }[]).map((b) => {
        if (b.type !== "image") return b;
        mcpPictures.push(Buffer.from(b.data ?? "", "base64"));
        return { type: "image" };
      });
      const how = client === web ? "/api/mcp" : "baton mcp";
      got.push(place(`${how}'s answer ${++asked} (${name})`, { ...result, content: blocks }));
      return blocks.map((b) => ("text" in b ? b.text : "")).join("\n");
    }

    const problems: string[] = [];
    try {
      const listed = await mcp.listTools();
      got.push(place("baton mcp's tool list", listed));
      await tool("profiles_list");
      const started = await tool("run_leak", { profile: "acct-a", input: { pin: VALUES.sensitive.value } });
      const id = /^run:\s*(\S+)/m.exec(started)?.[1];
      if (!id) throw new Error(`no run id in: ${started}`);
      expect(started).toContain("status: needs takeover");
      await tool("runs_list");
      await tool("runs_show", { run: id });
      await tool("runs_wait", { run: id });

      // The script's own pictures: the one it took, and the one of the takeover.
      const runDir = join(home, "runs", id);
      const logText = async () => (await api.call("runs.log", { params: { id } })).lines.map((l) => l.message);
      const boxesOf = async () => {
        const line = (await logText()).findLast((l) => l.startsWith("boxes "));
        return JSON.parse(line?.slice("boxes ".length) ?? "{}") as Record<string, Box>;
      };
      for (const name of ["shown.png", "failed-wait.png"])
        problems.push(...(await uncovered(`the run's ${name}`, await readFile(join(runDir, name)), await boxesOf(), GIVEN)));

      // ---- baton mcp's takeover ----
      await tool("takeover_claim", { run: id });
      await tool("page_snapshot", { run: id, view: "full" });
      await tool("page_screenshot", { run: id });
      /** Where things are now in the app's tab. */
      const liveBoxes = () =>
        withBrowser(async (pages) => {
          const tab = pages.find((p) => p.url().startsWith(app.url));
          if (!tab) throw new Error("no app tab");
          const boxes: Record<string, Box> = {};
          for (const b of [...NAMES.map((n) => `v-${n}`), "pw", "field", "ordinary"]) {
            const box = await tab.locator(`#${b}`).boundingBox();
            if (box) boxes[b] = box;
          }
          return boxes;
        });
      const mcpShot = mcpPictures.at(-1);
      if (!mcpShot) throw new Error("baton mcp gave no picture");
      // An agent's picture covers every value of the profile, the overridden one too.
      problems.push(...(await uncovered("baton mcp's picture", mcpShot, await liveBoxes(), NAMES)));
      await tool("page_act", {
        run: id,
        commands: [
          { kind: "snapshot" },
          { kind: "fill", target: { label: "Note" }, value: "hello" },
          { kind: "click", target: { role: "button", name: "Show" } },
          { kind: "select", target: { label: "Kind" }, option: "Two" },
          { kind: "press", key: "Tab", target: { label: "Note" } },
          { kind: "snapshot", view: "full" },
          { kind: "click", target: { role: "button", name: "Twin" } },
        ],
      });
      await tool("takeover_release", { run: id });

      // ---- the takeover over /api/mcp ----
      got.push(place("/api/mcp's tool list", await web.listTools()));
      await tool("profiles_list", {}, web);
      await tool("runs_list", {}, web);
      await tool("runs_show", { run: id }, web);
      await tool("runs_wait", { run: id }, web);
      await tool("takeover_claim", { run: id }, web);
      expect(await tool("page_snapshot", { run: id, view: "full" }, web)).toContain("[secret]");
      const pictures = mcpPictures.length;
      await tool("page_screenshot", { run: id }, web);
      const webShot = mcpPictures[pictures];
      if (!webShot) throw new Error("/api/mcp gave no picture");
      problems.push(...(await uncovered("/api/mcp's picture", webShot, await liveBoxes(), NAMES)));
      await tool(
        "page_act",
        {
          run: id,
          commands: [
            { kind: "fill", target: { label: "Note" }, value: "hello" },
            { kind: "snapshot", view: "full" },
            { kind: "click", target: { role: "button", name: "Twin" } },
          ],
        },
        web,
      );
      await tool("takeover_release", { run: id }, web);

      // ---- the API's takeover: every page command ----
      const claimed = (await ask("runs.claim", { params: { id }, body: { as: "reader" } })) as { claimId: string } | null;
      if (!claimed) throw new Error("the agent couldn't claim the run");
      const claim = claimed.claimId;
      const act = (command: PageCommand) => {
        sentCommands.add(command.kind);
        if (command.kind === "batch") for (const c of command.commands) sentCommands.add(c.kind);
        return ask("runs.page", { params: { id }, body: { claim, command } });
      };
      /** A command that has to work: refused, the path wouldn't be tried at all. */
      const must = async (command: PageCommand) => {
        const answer = (await act(command)) as { batch?: { failed: unknown } } | null;
        expect(answer && !answer.batch?.failed, `the page command ${JSON.stringify(command)}: ${got.at(-1)?.text}`).toBe(true);
        return answer;
      };
      await must({ kind: "snapshot" });
      await must({ kind: "snapshot", view: "usable", changes: true });
      const shot = (await must({ kind: "screenshot" })) as unknown as { file: { name: string } };
      const file = await client.fetchFile(`/api/runs/${id}/files/${shot.file.name}?claim=${claim}`);
      problems.push(...(await uncovered("the agent's picture", Buffer.from(file.data), await liveBoxes(), NAMES)));
      await must({ kind: "click", target: { role: "button", name: "Show" } });
      await must({ kind: "fill", target: { label: "Note" }, value: "hello again" });
      await must({ kind: "select", target: { label: "Kind" }, option: "One" });
      await must({ kind: "press", key: "Tab", target: { label: "Note" } });
      await must({ kind: "upload", target: { label: "File" }, files: [join(uploads, "picture.txt")] });
      await must({ kind: "batch", commands: [{ kind: "snapshot" }, { kind: "click", target: { role: "button", name: "Show" } }] });
      // Errors, whose words quote the page.
      await act({ kind: "click", target: { role: "button", name: "Twin" } });
      await act({ kind: "click", target: { role: "button", name: "Under" } });
      await act({ kind: "fill", target: { role: "button", name: "Save" }, value: "x" });
      await act({ kind: "select", target: { label: "Kind" }, option: "Missing" });
      await act({ kind: "goto", url: nobody.url });
      // An agent that knows a value uses it as an element's name and in an address: the audit log records both.
      await act({ kind: "click", target: { role: "button", name: VALUES.global.value, exact: true } });
      const carried = encodeURIComponent(VALUES.group.value);
      await act({ kind: "goto", url: `${app.url}/at/${carried}?q=${carried}#${carried}` });
      // A fresh page: a password filled by name, then shown.
      await must({ kind: "goto", url: app.url });
      await must({ kind: "fillSecret", target: { label: "Password" }, secret: "profile-pw" });
      await must({ kind: "click", target: { role: "button", name: "Show" } });
      await must({ kind: "snapshot" });
      await act({ kind: "eval", code: "return document.body.innerText" });
      await act({ kind: "action", name: "nothing" });
      for (const name of ["step", "failed-wait.png", "failed-wait.aria.txt", "failure.json", "log.jsonl", "console.jsonl"]) {
        // Only the refusal (403) counts: a request that's broken some other way proves nothing.
        const answer = await client.fetchFile(`/api/runs/${id}/files/${name}?claim=${claim}`).then(
          (f) => `ALLOWED ${Buffer.from(f.data).toString("utf8")}`,
          (e: unknown) => {
            if (e instanceof ApiError && e.code === "forbidden") return e.message;
            throw e;
          },
        );
        if (answer.startsWith("ALLOWED")) problems.push(`the agent downloaded the run's file ${name}`);
        got.push(place(`the agent's download of ${name}`, answer));
      }
      for (const name of ["runs.get", "runs.secrets"] as const) await ask(name, { params: { id } });
      await ask("runs.log", { params: { id }, query: {} });
      await ask("runs.list", { query: {} });
      await ask("runs.touch", { params: { id }, body: { claim } });
      await ask("runs.keep", { params: { id }, body: { claim } });
      await ask("health");
      await ask("status");
      await ask("session.get");
      await ask("profiles.list", { query: {} });
      await ask("automations.list");
      await ask("automations.get", { params: { name: "leak" } });
      await ask("stats.automations", { query: {} });
      for (const [name, input] of Object.entries(NOT_FOR_AGENTS)) {
        if ((await ask(name as RouteName, input)) !== null) problems.push(`the agent token may call ${name}`);
      }

      // ---- a site of someone else: it must not hear any value ----
      await must({ kind: "goto", url: other.url });
      const onOther = <T>(fn: (tab: import("playwright-core").Page) => Promise<T>) =>
        withBrowser(async (pages) => {
          const tab = pages.find((p) => p.url().startsWith(other.url));
          if (!tab) throw new Error("no tab on the other site");
          return fn(tab);
        });
      type Spying = { heard: string[] };
      // The spy itself works, in the page and in its frame.
      await onOther(async (tab) => {
        expect(tab.frames()).toHaveLength(2);
        for (const frame of tab.frames()) {
          await frame.evaluate(() => "a Marten-7731".includes("x"));
          expect(await frame.evaluate(() => (window as unknown as Spying).heard.length)).toBeGreaterThan(0);
          await frame.evaluate(() => {
            (window as unknown as Spying).heard.length = 0;
          });
        }
      });
      await must({ kind: "snapshot" });
      await must({ kind: "screenshot" });
      // Secrets of other sites are refused; the one that belongs here too is filled on purpose.
      for (const name of ["global-pw", "profile-pw", "shared-pw"])
        expect(await act({ kind: "fillSecret", target: { label: "Password" }, secret: name })).toBeNull();
      /** What the other site's page, then its frame, have heard so far. */
      const hear = async (): Promise<Place[]> => {
        const all = await onOther((tab) =>
          Promise.all(tab.frames().map((f) => f.evaluate(() => (window as unknown as Spying).heard.slice()))),
        );
        return all.map((h, i) => ({ where: `what the other site's ${i ? "frame" : "page"} heard`, text: h.join("\n") }));
      };
      // Until here nothing was filled in on purpose: no value at all may have been heard.
      problems.push(...search(await hear()));
      await must({ kind: "fillSecret", target: { label: "Password" }, secret: "group-pw" });
      await must({ kind: "click", target: { role: "button", name: "Show" } });
      await must({ kind: "fill", target: { label: "Note" }, value: "hello" });
      await must({ kind: "select", target: { label: "Kind" }, option: "Two" });
      await must({ kind: "press", key: "Tab", target: { label: "Note" } });
      await must({ kind: "upload", target: { label: "File" }, files: [join(uploads, "picture.txt")] });
      await must({
        kind: "batch",
        commands: [{ kind: "snapshot" }, { kind: "screenshot" }, { kind: "click", target: { role: "button", name: "Save" } }],
      });
      // What was filled into the page on purpose may be heard there, and nowhere else.
      const heard = await hear();
      expect(await onOther((tab) => tab.locator("#pw").inputValue())).toBe(VALUES.group.value);
      problems.push(...search(heard.slice(0, 1)).filter((f) => !f.startsWith('value "group"')), ...search(heard.slice(1)));
      await must({ kind: "goto", url: app.url });
      await ask("runs.release", { params: { id }, body: { claim } });

      // ---- on to a thrown error, then to the end ----
      await tool("takeover_claim", { run: id }, web);
      await tool("takeover_resume", { run: id, from: "boom" }, web);
      await tool("runs_wait", { run: id }, web);
      await ask("runs.get", { params: { id } });
      problems.push(
        ...(await uncovered("the run's failed-boom.png", await readFile(join(runDir, "failed-boom.png")), await boxesOf(), GIVEN)),
      );
      await ask("runs.resume", { params: { id }, body: { from: "finish" } });
      await expect.poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 60_000 }).toBe("done");
      await tool("runs_wait", { run: id });
      await tool("runs_show", { run: id });
      await ask("runs.get", { params: { id } });
      await ask("runs.log", { params: { id }, query: {} });

      // ---- the other ways to get a run: by hand, parked, stopped ----
      const manual = await tool("takeover_start", { profile: "acct-a", url: app.url });
      const manualId = /^run:\s*(\S+)/m.exec(manual)?.[1];
      if (!manualId) throw new Error(`no run id in: ${manual}`);
      await tool("takeover_park", { run: manualId, reason: "later" });
      await tool("takeover_resume", { run: manualId });
      await ask("runs.park", { params: { id: manualId }, body: {} });
      await ask("runs.stop", { params: { id: manualId } });
      const second = (await ask("runs.manual", { body: { profile: "acct-a" } })) as { id: string } | null;
      if (second) await ask("runs.stop", { params: { id: second.id } });
      // A reason given when parking, by someone who knows the stored ones (a sensitive input only its own run knows).
      const parked = await api.call("runs.manual", { body: { profile: "acct-a" } });
      await expect
        .poll(async () => (await api.call("runs.get", { params: { id: parked.id } })).status, { timeout: 60_000 })
        .toBe("needs_takeover");
      const storedValues = NAMES.filter((n) => n !== "sensitive").map((n) => VALUES[n].value);
      const reason = `path:park ${storedValues.join(" and ")}`;
      await api.call("runs.park", { params: { id: parked.id }, body: { reason: reason.slice(0, 500) } });
      await ask("runs.get", { params: { id: parked.id } });
      expect(got.at(-1)?.text).toContain("path:park [secret]");
      // A run started over the API too.
      const third = (await ask("runs.start", {
        body: { automation: "leak", profile: "acct-a", input: { pin: VALUES.sensitive.value } },
      })) as {
        id: string;
      } | null;
      if (third) await ask("runs.stop", { params: { id: third.id } });
      // By hand and a run of its own over /api/mcp too.
      const webManual = await tool("takeover_start", { profile: "acct-a", url: app.url }, web);
      const webManualId = /^run:\s*(\S+)/m.exec(webManual)?.[1];
      if (!webManualId) throw new Error(`no run id in: ${webManual}`);
      await tool("takeover_park", { run: webManualId, reason: "later" }, web);
      await ask("runs.stop", { params: { id: webManualId } });
      const webRun = await tool("run_leak", { profile: "acct-a", input: { pin: VALUES.sensitive.value } }, web);
      const webRunId = /^run:\s*(\S+)/m.exec(webRun)?.[1];
      if (!webRunId) throw new Error(`no run id in: ${webRun}`);
      await ask("runs.stop", { params: { id: webRunId } });
      await ask("runs.list", { query: {} });
      got.push({ where: "what baton mcp printed", text: mcpStderr });

      // Every route, page command and tool was really used.
      expect([...calledRoutes].sort()).toEqual(Object.keys(routes).sort());
      expect([...sentCommands].sort()).toEqual([...SEARCHED_COMMANDS, ...COMMANDS_NOT_FOR_AGENTS].sort());
      const offered = (await mcp.listTools()).tools.map((t) => t.name);
      expect([...calledTools].sort()).toEqual(offered.sort());
      expect([...calledOverWeb].sort()).toEqual(offered.sort());
      await web.close();
      await Promise.all(raw);
      expect(got.some((p) => p.where.startsWith("what /api/mcp sent") && p.text.includes("[secret]"))).toBe(true);

      // Every path really carried each value, and it came out masked.
      const log = (await logText()).join("\n");
      const paths = ["log", "log-json", "log-url", "log-basic", "cookie", "cookies", "title", "address", "page-text"];
      paths.push("page-html", "page-outer-html", "page-html-json", "file-name", "error");
      const lines = await readFile(join(runDir, "console.jsonl"), "utf8");
      for (const name of NAMES) {
        for (const path of paths) expect(log, `path ${path} of value "${name}"`).toContain(`path:${path} ${name} `);
        expect(log, `console.log of value "${name}"`).toContain(`path:console ${name} [secret]`);
        expect(log, `stderr of value "${name}"`).toContain(`path:stderr ${name} [secret]`);
        for (const path of ["page-console", "page-error"])
          expect(lines, `${path} of value "${name}"`).toContain(`path:${path} ${name} [secret]`);
      }
      expect(lines).toContain("requestfailed");
      for (const text of ["path:reason [secret]", "path:thrown [secret]", "path:page-content", "path:playwright"])
        expect(log).toContain(text);
      for (const name of ["failure.json", "failed-boom.aria.txt", "console.jsonl"])
        expect(await readFile(join(runDir, name), "utf8"), name).toContain("[secret]");

      // ---- the audit log, as an admin reads it ----
      const audit: unknown[] = [];
      for (let before: number | undefined; ; ) {
        const page = await api.call("audit.list", { query: { limit: 1000, ...(before === undefined ? {} : { before }) } });
        audit.push(...page.entries);
        if (page.next === null) break;
        before = page.next;
      }
      expect((await api.call("audit.check")).ok).toBe(true);
      const owner = localClient(resolve(home, "baton.sock"));
      const auditFiles = await Promise.all(
        ["csv", "jsonl"].map(async (format) => ({
          where: `the audit log's ${format}`,
          text: Buffer.from((await owner.fetchFile(`/api/audit/export?format=${format}`)).data),
        })),
      );
      // Not for agents either, the file as little as the rest.
      await expect(client.fetchFile("/api/audit/export")).rejects.toMatchObject({ code: "forbidden" });
      // The values did go past it.
      const entries = JSON.stringify(audit);
      for (const action of ["secret.set", "secret.use", "run.start", "run.page", "run.park", "settings.change"])
        expect(entries).toContain(`"action":"${action}"`);
      expect(entries).toContain("[secret]");

      // ---- the messages ----
      await expect.poll(() => mail.mails.length, { timeout: 30_000 }).toBeGreaterThan(0);
      await expect.poll(() => services.requests.length, { timeout: 30_000 }).toBeGreaterThan(1);
      // As sent, and without the invisible breaks, which would hide a value from the search.
      const posted = services.requests.map((r) => r.body).join("\n");
      const mailed = mail.mails.map((m) => readMail(m).text).join("\n");
      const messages = [posted, mailed].join("\n").replaceAll("\u200B", "");
      expect(messages).toContain("path:reason [secret]");
      const toServices: Place[] = [
        { where: "what Slack and Teams got", text: posted },
        { where: "what the mail server got", text: mailed },
        { where: "the messages without their breaks", text: messages },
      ].map((p) => ({ where: p.where, text: Buffer.from(p.text) }));

      // ---- the search ----
      await expect.poll(() => webhook.filter((w) => w.includes("run.done")).length, { timeout: 30_000 }).toBeGreaterThan(0);
      await expect.poll(async () => await readFile(hookFile, "utf8"), { timeout: 30_000 }).toContain("run.done");
      // Chrome's own files are the browser's, not Baton's: the pages put the values there.
      for (const [where, text] of [
        ["the command hook", await readFile(hookFile, "utf8")],
        ["the webhook", webhook.join("\n")],
      ] as const)
        for (const path of ["path:reason [secret]", "path:thrown [secret]"]) expect(text, where).toContain(path);
      expect((await api.call("runs.get", { params: { id } })).result).toEqual({ kept: "[secret]" });
      const stored = await files(home, (name) => name === "profiles" || name === "baton.sock");
      const places: Place[] = [
        ...got,
        ...stored,
        { where: "what the command hook got", text: await readFile(hookFile, "utf8") },
        { where: "what the webhook got", text: webhook.join("\n") },
        { where: "what the server printed", text: printed.join("") },
        place("the owner's runs.get", await api.call("runs.get", { params: { id } })),
        place("the owner's events.list", await api.call("events.list", { query: {} })),
        place("the owner's audit.list", audit),
        ...auditFiles,
        ...toServices,
        place("the owner's channels.list", await api.call("channels.list")),
      ];
      expect(stored.map((p) => p.where)).toContain("file baton.db");
      const db = new DatabaseSync(join(home, "baton.db"), { readOnly: true });
      const table = db.prepare("SELECT * FROM audit ORDER BY id").all();
      db.close();
      expect(table.length).toBeGreaterThan(20);
      places.push(place("the audit table", table));
      problems.push(...search(withoutExceptions(places)));
      expect(problems.join("\n")).toBe("");
      // Nor do the channels' own secrets show up anywhere, in what a message says either.
      for (const channelSecret of CHANNEL_SECRETS)
        expect(places.filter((p) => p.text.includes(channelSecret)).map((p) => p.where)).toEqual([]);

      // ---- the search works: what isn't protected is found, with its value, form and path ----
      // `state` in the database is the one value stored as it is: each exception is needed.
      for (const e of EXCEPTIONS) {
        const hits = stored.filter((p) => e.where.test(p.where) && p.text.includes(e.text));
        expect(hits.length, `nothing needs the exception: ${e.reason}`).toBeGreaterThan(0);
      }
      expect(search(stored).join("\n")).toMatch(/^value "profile" as raw|^value "profile" as JSON/m);
      await writeFile(join(runDir, "planted.txt"), `x ${encodeURIComponent(VALUES.global.value)} x`);
      expect(search(await files(home, (name) => name === "profiles" || name === "baton.sock")).join("\n")).toContain(
        `value "global" as URL component in file runs/${id}/planted.txt`,
      );
      process.stderr.write(`planted: ${Buffer.from(VALUES.sensitive.value).toString("base64")}\n`);
      expect(search([{ where: "what the server printed", text: printed.join("") }]).join("\n")).toContain(
        'value "sensitive" as base64 in what the server printed',
      );
    } finally {
      await mcp.close();
      await web.close();
    }
  }, 480_000);
});
