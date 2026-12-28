/**
 * End-to-end tests for `fillSecret` and `ctx.secret` against a real Baton server,
 * real Chrome on Xvfb, real local Unix socket, and `baton mcp` over stdio.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { ApiError, type PageCommand } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { api, EXAMPLE, home, listing, listings, site, useBaton } from "./runs-setup.ts";

const BATON_BIN = resolve("packages/baton/src/bin.ts");
const SDK_IMPORT = resolve("packages/sdk/src/index.ts");
const ZOD_IMPORT = import.meta.resolve("zod");

function connectMcpWithToken(token: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.BATON_HOME = home;
  env.BATON_TOKEN = token;
  delete env.BATON_URL;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BATON_BIN, "mcp"],
    env,
    stderr: "pipe",
  });
  const client = new McpClient({ name: "fill-secret-e2e", version: "1.0.0" });
  return { client, transport };
}

function firstText(result: Awaited<ReturnType<McpClient["callTool"]>>): string {
  const blocks = result.content as { type: string; text?: string }[];
  return blocks.find((b) => b.type === "text")?.text ?? "";
}

function extractRunId(text: string): string {
  const match = /^run:\s*(\S+)/m.exec(text);
  if (!match?.[1]) throw new Error(`could not find run id in:\n${text}`);
  return match[1];
}

async function startHtmlServer(handler: (url: string) => string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(handler(req.url ?? "/"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function assertNoSecretLeak(allOutputs: string[], secret: string) {
  const combined = allOutputs.join("\n");
  const forms = [secret, encodeURIComponent(secret), encodeURIComponent(secret).replace(/%20/g, "+"), JSON.stringify(secret).slice(1, -1)];
  for (const form of forms) {
    expect(combined).not.toContain(form);
  }
}

describe("fillSecret and ctx.secret (real browser)", () => {
  useBaton();

  it("lets an agent token sign in via baton mcp using fillSecret without ever seeing the password", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });
    await api.call("secrets.set", {
      body: { name: "fixture-pw", profile: "acct-a", value: "demo123", sites: [site.url] },
    });
    const agentTok = await api.call("tokens.create", { body: { name: "mcp-secret-agent", scope: "agent" } });
    const received: string[] = [];

    const { client, transport } = connectMcpWithToken(agentTok.token);
    await client.connect(transport);
    try {
      const started = await client.callTool(
        {
          name: "run_upload-listing",
          arguments: { profile: "acct-a", input: { site: site.url, listings: [listing("Secret kettle")] } },
        },
        { timeout: 60_000 },
      );
      const startText = firstText(started);
      received.push(startText);
      expect(started.isError).toBeFalsy();
      const runId = extractRunId(startText);

      // Claim shows the fillable secret name in one line, never its value.
      const claimed = await client.callTool({ name: "takeover_claim", arguments: { run: runId } }, { timeout: 60_000 });
      const claimText = firstText(claimed);
      received.push(claimText);
      expect(claimed.isError).toBeFalsy();
      expect(claimText).toContain("fixture-pw");

      const snap = await client.callTool({ name: "page_snapshot", arguments: { run: runId } }, { timeout: 30_000 });
      received.push(firstText(snap));
      expect(snap.isError).toBeFalsy();

      // Sign in using fillSecret instead of fill for Password.
      const act = await client.callTool(
        {
          name: "page_act",
          arguments: {
            run: runId,
            commands: [
              { kind: "fill", target: { label: "Username" }, value: "demo" },
              { kind: "fillSecret", target: { label: "Password" }, secret: "fixture-pw" },
              { kind: "snapshot" },
              { kind: "click", target: { role: "button", name: "Sign in" } },
            ],
          },
        },
        { timeout: 30_000 },
      );
      const actText = firstText(act);
      received.push(actText);
      expect(act.isError).toBeFalsy();
      expect(actText).toContain("done: 4");
      expect(actText).toContain("[secret]");

      const resumed = await client.callTool({ name: "takeover_resume", arguments: { run: runId } }, { timeout: 30_000 });
      received.push(firstText(resumed));
      expect(resumed.isError).toBeFalsy();

      const waited = await client.callTool({ name: "runs_wait", arguments: { run: runId } }, { timeout: 60_000 });
      received.push(firstText(waited));
      expect(waited.isError).toBeFalsy();
      expect(firstText(waited)).toContain("status: done");

      const created = await listings();
      expect(created.some((l) => l.title === "Secret kettle")).toBe(true);
      assertNoSecretLeak(received, "demo123");
    } finally {
      await client.close();
    }
  }, 120_000);

  it("enforces frame origin, password type, focus-change/nav races, no reading back in parts, and masking of echoed secrets", async () => {
    const SECRET = "TopS3cr3t&Pass!";
    const otherServer = await startHtmlServer((url) => {
      if (url === "/foreign") {
        return `<!doctype html><title>Foreign</title><input id="pw" type="password" aria-label="Foreign Password">`;
      }
      if (url.startsWith("/foreign-with-allowed-iframe")) {
        const iframeUrl = new URL(`http://127.0.0.1${url}`).searchParams.get("child") ?? "";
        return `<!doctype html><title>Foreign Host</title>
          <input id="host-pw" type="password" aria-label="Host Password">
          <iframe src="${iframeUrl}"></iframe>`;
      }
      return `<!doctype html><title>Other</title><input id="pw" type="password" aria-label="Other Password">`;
    });

    const allowedServer = await startHtmlServer((url) => {
      if (url === "/child") {
        return `<!doctype html><title>Allowed Child</title><input id="child-pw" type="password" aria-label="Child Password">`;
      }
      if (url === "/srcdoc") {
        return `<!doctype html><title>Srcdoc Host</title>
          <iframe srcdoc='<input id="sd-pw" type="password" aria-label="Srcdoc Password">'></iframe>`;
      }
      if (url === "/foreign-iframe") {
        return `<!doctype html><title>Allowed Host</title>
          <iframe src="${otherServer.url}/foreign"></iframe>`;
      }
      if (url === "/text-and-races") {
        return `<!doctype html><title>Fields</title>
          <input id="txt" type="text" aria-label="Plain Text">
          <input id="flip" type="password" aria-label="Flip On Focus" onfocus="this.type='text'">
          <input id="nav" type="password" aria-label="Nav On Focus" onfocus="location.href='/after-nav'">`;
      }
      if (url === "/after-nav") {
        return `<!doctype html><title>After Nav</title><p>Navigated</p>`;
      }
      if (url === "/show-and-echo") {
        return `<!doctype html><title>Show Password</title>
          <input id="pw" type="password" aria-label="Secret Password">
          <button id="toggle" onclick="const i=document.getElementById('pw'); i.type = i.type === 'password' ? 'text' : 'password';">Show password</button>
          <button id="echo" onclick="const v=document.getElementById('pw').value; document.title='T:' + v; history.replaceState(null,'','/show-and-echo?pw=' + encodeURIComponent(v)); document.getElementById('out').textContent='Val:' + v;">Echo</button>
          <div id="out"></div>`;
      }
      return `<!doctype html><title>Allowed</title>`;
    });

    const socket = resolve(home, "baton.sock");
    await api.call("secrets.set", {
      body: { name: "site-pw", profile: "acct-a", value: SECRET, sites: [allowedServer.url] },
    });
    const agentTok = await api.call("tokens.create", { body: { name: "attack-agent", scope: "agent" } });
    const agentClient = localClient(socket, agentTok.token);

    let runId = "";
    try {
      const manual = await agentClient.call("runs.manual", { body: { profile: "acct-a" } });
      runId = manual.id;
      await expect
        .poll(async () => (await agentClient.call("runs.get", { params: { id: runId } })).status, { timeout: 30_000 })
        .toBe("needs_takeover");
      let { claimId } = await agentClient.call("runs.claim", { params: { id: runId }, body: { as: "attack-agent" } });
      const act = (command: PageCommand) => agentClient.call("runs.page", { params: { id: runId }, body: { claim: claimId, command } });

      // 1. Wrong port (otherServer) is refused.
      await act({ kind: "goto", url: `${otherServer.url}/foreign` });
      await expect(act({ kind: "fillSecret", target: { label: "Foreign Password" }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });

      // 2. Allowed page with a foreign iframe: element inside foreign iframe is refused.
      await act({ kind: "goto", url: `${allowedServer.url}/foreign-iframe` });
      const snapForeignIframe = await act({ kind: "snapshot", view: "full" });
      const foreignRef = /textbox "Foreign Password" \[ref=([^\]]+)\]/.exec(snapForeignIframe.text ?? "")?.[1];
      if (!foreignRef) throw new Error("missing foreignRef");
      await expect(act({ kind: "fillSecret", target: { ref: foreignRef }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });

      // 3. Foreign page with an allowed iframe: host field refused, allowed iframe field allowed.
      await act({
        kind: "goto",
        url: `${otherServer.url}/foreign-with-allowed-iframe?child=${encodeURIComponent(`${allowedServer.url}/child`)}`,
      });
      const snapHost = await act({ kind: "snapshot", view: "full" });
      const hostRef = /textbox "Host Password" \[ref=([^\]]+)\]/.exec(snapHost.text ?? "")?.[1];
      const childRef = /textbox "Child Password" \[ref=([^\]]+)\]/.exec(snapHost.text ?? "")?.[1];
      if (!hostRef || !childRef) throw new Error("missing hostRef or childRef");
      await expect(act({ kind: "fillSecret", target: { ref: hostRef }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(act({ kind: "fillSecret", target: { ref: childRef }, secret: "site-pw" })).resolves.toBeDefined();

      // 4. srcdoc iframe is refused.
      await act({ kind: "goto", url: `${allowedServer.url}/srcdoc` });
      const snapSrcdoc = await act({ kind: "snapshot", view: "full" });
      const srcdocRef = /textbox "Srcdoc Password" \[ref=([^\]]+)\]/.exec(snapSrcdoc.text ?? "")?.[1];
      if (!srcdocRef) throw new Error("missing srcdocRef");
      await expect(act({ kind: "fillSecret", target: { ref: srcdocRef }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });

      // 5. Text field, field flipping to text on focus, and page navigating on focus are all refused.
      await act({ kind: "goto", url: `${allowedServer.url}/text-and-races` });
      await expect(act({ kind: "fillSecret", target: { label: "Plain Text" }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(act({ kind: "fillSecret", target: { label: "Flip On Focus" }, secret: "site-pw" })).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(act({ kind: "fillSecret", target: { label: "Nav On Focus" }, secret: "site-pw" })).rejects.toBeInstanceOf(ApiError);

      // 6. "Show password", snapshot, blocked editing keys, release + reclaim + snapshot, and echoed value masking.
      await act({ kind: "goto", url: `${allowedServer.url}/show-and-echo` });
      await act({ kind: "fillSecret", target: { label: "Secret Password" }, secret: "site-pw" });
      await act({ kind: "click", target: { role: "button", name: "Show password" } });

      // Snapshot still masks the filled field as [secret] even when type="text".
      const snapAfterShow = await act({ kind: "snapshot", view: "full" });
      expect(snapAfterShow.text).toContain("[secret]");
      assertNoSecretLeak([snapAfterShow.text ?? ""], SECRET);

      // Focus the field and verify Backspace, Control+a, Control+c, Shift+ArrowLeft are all refused.
      await act({ kind: "click", target: { label: "Secret Password" } });
      for (const key of ["Backspace", "Control+a", "Control+c", "Shift+ArrowLeft"]) {
        await expect(act({ kind: "press", key }), `key ${key}`).rejects.toMatchObject({ code: "forbidden" });
      }
      // Enter/Tab/Escape are allowed.
      await expect(act({ kind: "press", key: "Tab" })).resolves.toBeDefined();

      // Release and claim again (new page-tool session): snapshot still shows [secret].
      await agentClient.call("runs.release", { params: { id: runId }, body: { claim: claimId } });
      const reclaimed = await agentClient.call("runs.claim", { params: { id: runId }, body: { as: "attack-agent-2" } });
      claimId = reclaimed.claimId;
      const snapAfterReclaim = await act({ kind: "snapshot", view: "full" });
      expect(snapAfterReclaim.text).toContain("[secret]");
      assertNoSecretLeak([snapAfterReclaim.text ?? ""], SECRET);

      // Site prints the value, puts it in the URL and in the title: all masked out.
      await act({ kind: "click", target: { role: "button", name: "Echo" } });
      const echoed = await act({ kind: "snapshot", view: "full" });
      expect(echoed.title).toContain("[secret]");
      expect(echoed.url).toContain("[secret]");
      expect(echoed.text).toContain("[secret]");
      assertNoSecretLeak([echoed.title, echoed.url, echoed.text ?? ""], SECRET);
    } finally {
      if (runId) await api.call("runs.stop", { params: { id: runId } }).catch(() => {});
      await allowedServer.close();
      await otherServer.close();
    }
  }, 120_000);

  it("doesn't let an agent token work the password out piece by piece", async () => {
    const SECRET = "TopS3cr3t&Pass!";
    // A site that copies the typed value into the `value` attribute, and swaps the field on "Show password", as React sites do.
    const server = await startHtmlServer(
      () => `<!doctype html><title>Sign in</title>
        <div id="w"><input type="password" aria-label="Password" oninput="this.setAttribute('value', this.value)"></div>
        <button onclick="const o=document.querySelector('#w input');const n=document.createElement('input');n.setAttribute('aria-label','Password');n.setAttribute('value',o.value);o.replaceWith(n)">Show password</button>
        <button onclick="document.getElementById('out').textContent='You signed in with a password, and this is it: '+document.querySelector('#w input').value">Print</button>
        <button onclick="for (const f of document.querySelectorAll('.copy')) { f.value = f.textContent = document.querySelector('#w input').value }">Copy</button>
        <input class="copy" aria-label="Note"><textarea class="copy" aria-label="Long note"></textarea>
        <div class="copy" contenteditable aria-label="Editor"></div>
        <button onfocus="document.querySelector('[aria-label=Note]').focus()">Passes focus on</button>
        <div id="closed"></div>
        <p id="out"></p>
        <script>
          const root = document.getElementById('closed').attachShadow({ mode: 'closed' });
          root.innerHTML = '<input value="hidden inside">';
          const go = document.body.appendChild(document.createElement('button'));
          go.textContent = 'Focus hidden field';
          go.onclick = () => root.querySelector('input').focus();
        </script>`,
    );
    await api.call("secrets.set", { body: { name: "site-pw", profile: "acct-a", value: SECRET, sites: [server.url] } });
    const { token } = await api.call("tokens.create", { body: { name: "guessing-agent", scope: "agent" } });
    const agent = localClient(resolve(home, "baton.sock"), token);

    let id = "";
    try {
      id = (await agent.call("runs.manual", { body: { profile: "acct-a" } })).id;
      await expect.poll(async () => (await agent.call("runs.get", { params: { id } })).status, { timeout: 30_000 }).toBe("needs_takeover");
      const { claimId } = await agent.call("runs.claim", { params: { id }, body: { as: "guessing-agent" } });
      const act = (command: PageCommand) => agent.call("runs.page", { params: { id }, body: { claim: claimId, command } });
      const button = (name: string) => act({ kind: "click", target: { role: "button", name } });
      const snapshot = async () => (await act({ kind: "snapshot", view: "full" })).text ?? "";

      await act({ kind: "goto", url: server.url });
      await act({ kind: "fillSecret", target: { label: "Password" }, secret: "site-pw" });

      // Guessing with selectors: refused whether the guess is right or wrong, also inside a role.
      for (const start of ["T", "X"]) {
        const selector = `input[value^="${start}"]`;
        await expect(act({ kind: "click", target: { selector } })).rejects.toMatchObject({ code: "forbidden" });
        await expect(act({ kind: "click", target: { role: `textbox >> css=${selector}` } })).rejects.toMatchObject({ code: "invalid" });
      }

      // Guessing with part of a printed text: right and wrong guesses get the same answer, which quotes nothing.
      await button("Print");
      expect(await snapshot()).toContain("this is it: [secret]");
      const answers = await Promise.all(
        ["this is it: T", "this is it: X"].map((text) =>
          act({ kind: "click", target: { text } }).then(
            () => "clicked",
            (e: Error) => e.message.replaceAll(text, "TEXT"),
          ),
        ),
      );
      expect(answers[0]).toContain("Timeout");
      expect(answers[1]).toBe(answers[0]);
      const printed = /paragraph \[ref=([^\]]+)\]: You signed/.exec(await snapshot())?.[1] ?? "";
      const quoted = await act({ kind: "fill", target: { ref: printed }, value: "x" }).catch((e: Error) => e.message);
      expect(quoted).toContain("locator.fill");
      expect(quoted).not.toContain("You signed");

      // Shortening a shown or copied value: only `fill` changes text. Keys that keep it still work.
      await button("Copy");
      await button("Show password");
      for (const label of ["Password", "Note", "Long note", "Editor"]) {
        await act({ kind: "click", target: { label } });
        for (const key of ["Backspace", "Delete", "x", "Control+a", "Control+c", "Shift+ArrowLeft"]) {
          await expect(act({ kind: "press", key }), `${key} in ${label}`).rejects.toMatchObject({ code: "forbidden" });
        }
        await act({ kind: "press", key: "ArrowLeft" });
      }
      for (const label of ["Long note", "Editor"]) {
        await expect(act({ kind: "press", key: "Enter", target: { label } }), label).rejects.toMatchObject({ code: "forbidden" });
      }
      await expect(act({ kind: "press", key: "Tab", target: { label: "Editor" } })).rejects.toMatchObject({ code: "forbidden" });
      await button("Focus hidden field");
      await expect(act({ kind: "press", key: "Backspace" })).rejects.toMatchObject({ code: "forbidden" });
      const passesOn = { role: "button", name: "Passes focus on" };
      await expect(act({ kind: "press", key: "Backspace", target: passesOn })).rejects.toMatchObject({ code: "forbidden" });
      const after = await snapshot();
      expect(after.match(/\[secret\]/g)).toHaveLength(5);
      assertNoSecretLeak([after], SECRET);
      expect(after).not.toMatch(/TopS|Pass!/);

      // The owner's token isn't limited: it may read the page anyway.
      await agent.call("runs.release", { params: { id }, body: { claim: claimId } });
      const owner = await api.call("runs.claim", { params: { id }, body: { as: "owner" } });
      const command: PageCommand = { kind: "click", target: { selector: "#out" } };
      await api.call("runs.page", { params: { id }, body: { claim: owner.claimId, command } });
    } finally {
      if (id) await api.call("runs.stop", { params: { id } }).catch(() => {});
      await server.close();
    }
  }, 120_000);

  it("supports ctx.secret in steps, in takeover actions, with missing names, and after a resume in a new process", async () => {
    await api.call("secrets.set", {
      body: { name: "script-only-key", profile: "acct-a", value: "alpha-1111" },
    });
    await api.call("secrets.set", {
      body: { name: "after-resume-key", profile: "acct-a", value: "beta-2222" },
    });

    const autoFile = join(home, "secret-auto.ts");
    await writeFile(
      autoFile,
      `import { defineAutomation } from ${JSON.stringify(SDK_IMPORT)};
import { z } from ${JSON.stringify(ZOD_IMPORT)};

export default defineAutomation({
  name: "secret-auto",
  input: z.object({}),
  state: z.object({
    step1Len: z.number().default(0),
    missingErr: z.string().default(""),
    step2Len: z.number().default(0),
  }),
  start: "first",
  steps: {
    first: async (ctx) => {
      const val = await ctx.secret("script-only-key");
      ctx.state.step1Len = val.length;
      try {
        await ctx.secret("no-such-secret");
      } catch (e) {
        ctx.state.missingErr = e instanceof Error ? e.message : String(e);
      }
      return "pause";
    },
    pause: async (ctx) => ctx.handover("check action and resume"),
    second: async (ctx) => {
      const val = await ctx.secret("after-resume-key");
      ctx.state.step2Len = val.length;
      return "done";
    },
  },
  actions: {
    "check-secret": {
      describe: "Reads script-only-key inside an action",
      run: async (ctx) => {
        const val = await ctx.secret("script-only-key");
        await ctx.page.setContent("<p id='len'>" + val.length + "</p>");
      },
    },
  },
  result: (state) => state,
});
`,
    );

    await api.call("automations.add", { body: { path: autoFile } });
    const started = await api.call("runs.start", { body: { automation: "secret-auto", profile: "acct-a", input: {} } });

    await expect
      .poll(async () => (await api.call("runs.get", { params: { id: started.id } })).status, { timeout: 30_000 })
      .toBe("needs_takeover");

    const waiting = await api.call("runs.get", { params: { id: started.id } });
    expect(waiting.state).toMatchObject({ step1Len: 10 });
    expect((waiting.state as { missingErr: string }).missingErr).toContain("no-such-secret");

    // Run takeover action that calls ctx.secret("script-only-key").
    const { claimId } = await api.call("runs.claim", { params: { id: started.id }, body: { as: "tester" } });
    await api.call("runs.page", {
      params: { id: started.id },
      body: { claim: claimId, command: { kind: "action", name: "check-secret" } },
    });
    const snap = await api.call("runs.page", {
      params: { id: started.id },
      body: { claim: claimId, command: { kind: "snapshot", view: "full" } },
    });
    expect(snap.text).toContain("10");

    // Resume at step "second" (new run process!) and verify ctx.secret still works.
    await api.call("runs.resume", { params: { id: started.id }, body: { claim: claimId, from: "second" } });
    await expect.poll(async () => (await api.call("runs.get", { params: { id: started.id } })).status, { timeout: 30_000 }).toBe("done");
    const done = await api.call("runs.get", { params: { id: started.id } });
    expect(done.result).toMatchObject({ step1Len: 10, step2Len: 9 });
  }, 120_000);

  it("keeps a value out of every text file of a run that prints it, logs it and fails", async () => {
    const SECRET = "made-up <pw> & 42";
    await api.call("secrets.set", { body: { name: "printed-pw", profile: "acct-a", value: SECRET } });
    const autoFile = join(home, "leaky-auto.ts");
    await writeFile(
      autoFile,
      `import { defineAutomation } from ${JSON.stringify(SDK_IMPORT)};
import { z } from ${JSON.stringify(ZOD_IMPORT)};

export default defineAutomation({
  name: "leaky-auto",
  input: z.object({}),
  start: "only",
  steps: {
    only: async (ctx) => {
      const val = await ctx.secret("printed-pw");
      await ctx.page.setContent("<title>Echo</title><p id='out'></p>");
      await ctx.page.evaluate((v) => {
        document.getElementById("out")!.textContent = "Your password is " + v;
        document.title = v;
        console.error("page got " + v);
      }, val);
      ctx.log.info("script got " + val);
      console.log("printed " + val);
      throw new Error("could not sign in with " + val);
    },
  },
});
`,
    );
    await api.call("automations.add", { body: { path: autoFile } });
    const { id } = await api.call("runs.start", { body: { automation: "leaky-auto", profile: "acct-a", input: {} } });
    await expect.poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 30_000 }).toBe("needs_takeover");

    const dir = join(home, "runs", id);
    const names = (await readdir(dir)).filter((n) => !n.endsWith(".png"));
    expect(names).toEqual(expect.arrayContaining(["console.jsonl", "failure.json", "log.jsonl"]));
    expect(names.some((n) => n.endsWith(".aria.txt"))).toBe(true);
    const texts = await Promise.all(names.map((n) => readFile(join(dir, n), "utf8")));
    assertNoSecretLeak(texts, SECRET);
    for (const n of ["console.jsonl", "failure.json", "log.jsonl"]) expect(texts[names.indexOf(n)], n).toContain("[secret]");
    const run = await api.call("runs.get", { params: { id } });
    assertNoSecretLeak([JSON.stringify(run)], SECRET);
    await api.call("runs.stop", { params: { id } });
  }, 90_000);
});
