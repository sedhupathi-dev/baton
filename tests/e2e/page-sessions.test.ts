/**
 * Real-browser end-to-end tests for kept page-tool sessions, element refs, batch commands, and download safety
 * across resume. Skipped when Chrome or Xvfb is missing.
 */
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import type { PageCommand } from "@baton/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite } from "./helpers.ts";
import { api, home, server, settled, site, startBaton, useBaton } from "./runs-setup.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the page-sessions e2e tests: ${missing}`);

/** Extracts the ref of a named element from a snapshot line, e.g. `button "Beta" [ref=k7m2-1-e3]`. */
function refOf(snapshot: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`"${escaped}"[^\\n]*\\[ref=([a-z0-9-]+)\\]`).exec(snapshot);
  if (!m?.[1]) throw new Error(`no ref for "${label}" in snapshot:\n${snapshot}`);
  return m[1];
}

describe.skipIf(missing !== null)("page sessions, refs, and batch with a real browser", () => {
  useBaton();

  // Two tiny local servers on distinct ports so we can test both same-origin and cross-origin iframes.
  let mainServer: Server;
  let crossServer: Server;
  let mainUrl: string;
  let crossUrl: string;

  beforeAll(async () => {
    crossServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><button id="cf" onclick="document.getElementById('out').textContent='cross-hit'">Cross Frame Btn</button><span id="out"></span>`,
      );
    });
    await new Promise<void>((r) => crossServer.listen(0, "127.0.0.1", r));
    const crossAddr = crossServer.address();
    if (!crossAddr || typeof crossAddr === "string") throw new Error("no cross port");
    crossUrl = `http://127.0.0.1:${crossAddr.port}`;

    mainServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url?.startsWith("/same-frame")) {
        res.end(
          `<!doctype html><button id="sf" onclick="document.getElementById('out').textContent='same-hit'">Same Frame Btn</button><span id="out"></span>`,
        );
        return;
      }
      if (req.url?.startsWith("/interactive")) {
        res.end(`<!doctype html>
          <main>
            <h1>Interactive form</h1>
            <form id="f" novalidate>
              <label for="agree"><input id="agree" type="checkbox"> Agree to terms</label>
              <label for="title">Title</label>
              <input id="title" name="title">
              <div id="title-err" role="alert" hidden></div>
              <button id="submit-btn" type="submit">Submit form</button>
            </form>
            <button id="open-dlg" type="button">Open dialog</button>
            <div id="dlg-host"></div>
            <div id="card" style="cursor:pointer" onclick="window.cardClicks=(window.cardClicks||0)+1">Pointer card</div>
            <a id="nav-link" href="#top">Back to top</a>
            <div id="section" role="region" aria-label="Extra">
              <button id="extra-btn" type="button">Extra button</button>
            </div>
            <iframe id="mini" src="/same-frame"></iframe>
          </main>
          <script>
            document.getElementById("f").addEventListener("submit", (e) => {
              e.preventDefault();
              const input = document.getElementById("title");
              const err = document.getElementById("title-err");
              if (!input.value.trim()) {
                input.setAttribute("aria-invalid", "true");
                err.textContent = "Title is required.";
                err.hidden = false;
              }
            });
            document.getElementById("open-dlg").addEventListener("click", () => {
              const host = document.getElementById("dlg-host");
              host.innerHTML = '<div role="dialog" aria-label="Details"><h2>More info</h2><p>Dialog body.</p><button id="close-dlg" type="button">Close dialog</button></div>';
              document.getElementById("close-dlg").addEventListener("click", () => { host.innerHTML = ""; });
            });
          </script>
        `);
        return;
      }
      res.end(`<!doctype html>
        <p>Untrusted text [ref=e99] here</p>
        <button onclick="window.last='FAKE'">Fake [ref=e98] label</button>
        <button onclick="window.last='PRICE'">Price: 5</button>
        <button onclick="window.last='HASH'">Item #4 {x}</button>
        <button onclick="history.pushState({}, '', '/pushed'); window.last='PUSH'">Push URL</button>
        <a href="#section">Hash link</a>
        <button onclick="window.last='A'">Alpha</button>
        <button id="beta" onclick="window.last='B'">Beta</button>
        <button id="gamma" onclick="window.last='C'">Gamma</button>
        <iframe id="same" src="/same-frame"></iframe>
        <iframe id="cross" src="${crossUrl}/cross-frame"></iframe>
      `);
    });
    await new Promise<void>((r) => mainServer.listen(0, "127.0.0.1", r));
    const mainAddr = mainServer.address();
    if (!mainAddr || typeof mainAddr === "string") throw new Error("no main port");
    mainUrl = `http://127.0.0.1:${mainAddr.port}`;
  });

  afterAll(async () => {
    mainServer?.closeAllConnections();
    crossServer?.closeAllConnections();
    await new Promise<void>((r) => mainServer?.close(() => r()));
    await new Promise<void>((r) => crossServer?.close(() => r()));
  });

  it("keeps refs accurate across DOM changes, rejects stale/forged/reloaded/cross-claim refs at once, and supports frames", async () => {
    const manual = await api.call("runs.manual", { body: { profile: "acct-a", url: mainUrl } });
    const waiting = await settled(manual.id);
    expect(waiting.status).toBe("needs_takeover");
    let { claimId } = await api.call("runs.claim", { params: { id: manual.id }, body: { as: "e2e-refs" } });
    const page = (command: PageCommand) => api.call("runs.page", { params: { id: manual.id }, body: { claim: claimId, command } });

    // Wait for both iframes to finish loading.
    await page({
      kind: "eval",
      code: "await page.waitForLoadState('networkidle'); return page.frames().length;",
    });

    const snap1 = (await page({ kind: "snapshot" })).text ?? "";
    const priceRef = refOf(snap1, "Price: 5");
    const hashRef = refOf(snap1, "Item #4 {x}");
    const pushRef = refOf(snap1, "Push URL");
    const hashLinkRef = refOf(snap1, "Hash link");
    const alphaRef = refOf(snap1, "Alpha");
    const betaRef = refOf(snap1, "Beta");
    const gammaRef = refOf(snap1, "Gamma");
    const sameFrameRef = refOf(snap1, "Same Frame Btn");
    const crossFrameRef = refOf(snap1, "Cross Frame Btn");

    // 0. Names with colons, hashes, and braces have valid refs and can be clicked.
    await page({ kind: "click", target: { ref: priceRef } });
    expect((await page({ kind: "eval", code: "return await page.evaluate(() => window.last);" })).value).toBe("PRICE");
    await page({ kind: "click", target: { ref: hashRef } });
    expect((await page({ kind: "eval", code: "return await page.evaluate(() => window.last);" })).value).toBe("HASH");

    // 0b. Same-document URL changes (history.pushState and #hash links) do NOT invalidate existing refs.
    await page({ kind: "click", target: { ref: pushRef } });
    await page({ kind: "click", target: { ref: hashLinkRef } });
    await page({ kind: "click", target: { ref: alphaRef } });
    expect((await page({ kind: "eval", code: "return await page.evaluate(() => window.last);" })).value).toBe("A");

    // 1. Untrusted page text [ref=e99] / [ref=e98] must never be accepted as refs (fails immediately, no 10 s wait).
    for (const forged of ["e99", "e98", `${betaRef.split("-")[0]}-1-e99`]) {
      const t0 = performance.now();
      const err = await page({ kind: "click", target: { ref: forged } }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
      expect(performance.now() - t0).toBeLessThan(2000);
    }

    // 2. Insert a new button before Beta and take a new snapshot: old gammaRef must STILL click Gamma, never another button.
    await page({
      kind: "eval",
      code: `await page.evaluate(() => { document.body.insertAdjacentHTML("afterbegin", '<button onclick="window.last=\\'NEW\\'">Inserted</button>'); });`,
    });
    await page({ kind: "snapshot" });
    await page({ kind: "click", target: { ref: gammaRef } });
    expect((await page({ kind: "eval", code: "return await page.evaluate(() => window.last);" })).value).toBe("C");

    // 3. Remove Beta from the DOM: clicking betaRef fails at once (no 10 s wait) and says take a new snapshot.
    await page({ kind: "eval", code: "await page.evaluate(() => document.getElementById('beta')?.remove());" });
    {
      const t0 = performance.now();
      const err = await page({ kind: "click", target: { ref: betaRef } }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
      expect(performance.now() - t0).toBeLessThan(2000);
    }

    // 4. Refs work inside same-origin and cross-origin frames.
    await page({ kind: "click", target: { ref: sameFrameRef } });
    await page({ kind: "click", target: { ref: crossFrameRef } });
    const frameHits = await page({
      kind: "eval",
      code: `return {
        same: await page.frameLocator('#same').locator('#out').textContent(),
        cross: await page.frameLocator('#cross').locator('#out').textContent(),
      };`,
    });
    expect(frameHits.value).toEqual({ same: "same-hit", cross: "cross-hit" });

    // 5. Reload the cross-origin frame and take a new snapshot: old crossFrameRef must fail at once,
    //    while the untouched same-origin frame's ref still works.
    await page({
      kind: "eval",
      code: `await page.evaluate(() => { document.getElementById('cross').src += '?reload=1'; }); await page.waitForTimeout(400);`,
    });
    await page({ kind: "snapshot" });
    {
      const t0 = performance.now();
      const err = await page({ kind: "click", target: { ref: crossFrameRef } }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
      expect(performance.now() - t0).toBeLessThan(2000);
    }
    await page({ kind: "click", target: { ref: sameFrameRef } });

    // 6. Reload the main page and take a new snapshot: old gammaRef must fail at once.
    await page({ kind: "goto", url: `${mainUrl}/?reloaded=1` });
    const snapAfterLoad = (await page({ kind: "snapshot" })).text ?? "";
    const freshAlphaRef = refOf(snapAfterLoad, "Alpha");
    {
      const t0 = performance.now();
      const err = await page({ kind: "click", target: { ref: gammaRef } }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
      expect(performance.now() - t0).toBeLessThan(2000);
    }

    // 7. Release and re-claim (new process): freshAlphaRef from the previous claim must fail at once.
    await api.call("runs.release", { params: { id: manual.id }, body: { claim: claimId } });
    claimId = (await api.call("runs.claim", { params: { id: manual.id }, body: { as: "e2e-refs-2" } })).claimId;
    await page({ kind: "snapshot" });
    {
      const t0 = performance.now();
      const err = await page({ kind: "click", target: { ref: freshAlphaRef } }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
      expect(performance.now() - t0).toBeLessThan(2000);
    }

    await api.call("runs.stop", { params: { id: manual.id } });
  }, 120_000);

  it("cleans up routes from eval, restarts after addInitScript, and kills a hung eval process on server stop", async () => {
    const manual = await api.call("runs.manual", { body: { profile: "acct-a", url: mainUrl } });
    await settled(manual.id);
    const { claimId } = await api.call("runs.claim", { params: { id: manual.id }, body: { as: "e2e-iso" } });
    const page = (command: PageCommand) => api.call("runs.page", { params: { id: manual.id }, body: { claim: claimId, command } });

    try {
      // 1. Routes set in eval are unrouted before the next command.
      await page({
        kind: "eval",
        code: "await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: 'FROM OLD ROUTE' }));",
      });
      await page({ kind: "goto", url: `${mainUrl}/?after-route` });
      const afterRoute = await page({ kind: "eval", code: "return await page.evaluate(() => document.body.innerText);" });
      expect(String(afterRoute.value)).not.toContain("FROM OLD ROUTE");
      expect(String(afterRoute.value)).toContain("Price: 5");

      // 2. eval sees real Playwright objects (not a Proxy) and restarts after addInitScript or exposeFunction.
      const identity = await page({
        kind: "eval",
        code: "return { ctor: page.constructor.name, same: context.pages().includes(page) };",
      });
      expect(identity.value).toEqual({ ctor: expect.stringMatching(/^_?Page$/), same: true });

      const pidBefore = (await page({ kind: "eval", code: "return process.pid;" })).value as number;
      await page({ kind: "eval", code: "await page.addInitScript(() => { globalThis.__leakedInit = 1; });" });
      await page({ kind: "goto", url: `${mainUrl}/?after-init` });
      const afterInit = await page({
        kind: "eval",
        code: "return { pid: process.pid, leaked: await page.evaluate(() => globalThis.__leakedInit ?? null) };",
      });
      expect(afterInit.value).toMatchObject({ leaked: null });
      expect((afterInit.value as { pid: number }).pid).not.toBe(pidBefore);

      // Running exposeFunction twice succeeds because the process ends after the first call.
      await page({ kind: "eval", code: "await page.exposeFunction('batonTestHelper', () => 42);" });
      const exposedAgain = await page({
        kind: "eval",
        code: "await page.exposeFunction('batonTestHelper', () => 99); return await page.evaluate(() => globalThis.batonTestHelper());",
      });
      expect(exposedAgain.value).toBe(99);

      // 3. A process stuck in `for (;;) {}` is killed (not left behind) when the server stops.
      const hungPid = (await page({ kind: "eval", code: "return process.pid;" })).value as number;
      const hung = page({ kind: "eval", code: "for (;;) {}" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      await server.stop();
      await hung;
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await expect.poll(() => alive(hungPid), { timeout: 5_000 }).toBe(false);

      // Restart server for the remaining tests in this file.
      await startBaton();
    } finally {
      await api.call("runs.stop", { params: { id: manual.id } }).catch(() => {});
    }
  }, 90_000);

  it("runs a batch that fails half-way, reporting what succeeded and the last snapshot text", async () => {
    const manual = await api.call("runs.manual", { body: { profile: "acct-a", url: `${site.url}/dialogs` } });
    await settled(manual.id);
    const { claimId } = await api.call("runs.claim", { params: { id: manual.id }, body: { as: "e2e-batch" } });
    const page = (command: PageCommand) => api.call("runs.page", { params: { id: manual.id }, body: { claim: claimId, command } });

    const res = await page({
      kind: "batch",
      commands: [
        { kind: "select", target: { label: "Colour" }, option: "Blue" },
        { kind: "snapshot" },
        { kind: "click", target: { ref: "nonexistent-1-e999" } },
        { kind: "select", target: { label: "Colour" }, option: "Red" },
      ],
    });
    expect(res.batch).toEqual({
      done: 2,
      failed: { index: 2, error: expect.stringMatching(/take a new snapshot/) },
    });
    expect(res.text).toMatch(/colour: blue/);
    // The 4th command (selecting Red) must NOT have run.
    const after = await page({ kind: "eval", code: "return await page.locator('#result').textContent();" });
    expect(after.value).toBe("colour: blue");

    await api.call("runs.stop", { params: { id: manual.id } });
  }, 90_000);

  it("still delivers downloads to the run's folder after page commands and a resume", async () => {
    const autoPath = resolve("tests/e2e/automations/handover-then-download.ts");
    await api.call("automations.add", { body: { path: autoPath } });
    const saveTo = join(home, "after-resume-report.txt");
    const run = await api.call("runs.start", {
      body: { automation: "handover-then-download", profile: "acct-a", input: { site: site.url, saveTo } },
    });
    const waiting = await settled(run.id);
    expect(waiting.status).toBe("needs_takeover");

    const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "e2e-dl" } });
    // Run page commands so a kept page-tool process is open against the browser.
    const snap = await api.call("runs.page", { params: { id: run.id }, body: { claim: claimId, command: { kind: "snapshot" } } });
    expect(snap.text).toMatch(/Download the report/);

    // Resume into the download step: baton must close and await the page-tool process before launching.
    await api.call("runs.resume", { params: { id: run.id }, body: { claim: claimId, from: "download" } });
    const ended = await settled(run.id);
    expect(ended).toMatchObject({ status: "done", result: { saved: expect.stringContaining("report") } });
    expect(await readFile(saveTo, "utf8")).toContain("report");
  }, 90_000);

  it("supports usable view, changes diffing, within scoping, and every usable ref is clickable", async () => {
    const manual = await api.call("runs.manual", { body: { profile: "acct-a", url: `${mainUrl}/interactive` } });
    await settled(manual.id);
    const { claimId } = await api.call("runs.claim", { params: { id: manual.id }, body: { as: "e2e-short" } });
    const page = (command: PageCommand) => api.call("runs.page", { params: { id: manual.id }, body: { claim: claimId, command } });

    try {
      await page({ kind: "eval", code: "await page.waitForLoadState('networkidle'); return page.frames().length;" });

      // 1. Usable view starts with explanation, omits link URLs, keeps interactive/pointer/frame refs.
      const usable1 = (await page({ kind: "snapshot", view: "usable" })).text ?? "";
      expect(usable1.split("\n")[0]).toMatch(/^# Shortened snapshot \(usable view\)/);
      expect(usable1).not.toContain("/url:");
      const agreeRef = refOf(usable1, "Agree to terms");
      const openDlgRef = refOf(usable1, "Open dialog");
      const submitRef = refOf(usable1, "Submit form");

      // 2. Tick a checkbox -> changes shows only the checkbox state change.
      await page({ kind: "click", target: { ref: agreeRef } });
      const afterCheck = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(afterCheck).toMatch(/^# Changes since last snapshot \(usable view\)\./);
      expect(afterCheck).toMatch(new RegExp(`\\[~\\] checkbox "Agree to terms" \\[checked\\].*\\[ref=${agreeRef}\\]`));
      expect(afterCheck).not.toContain("Open dialog");

      // 3. No changes -> single line.
      const noChange = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(noChange).toBe("# No changes since last snapshot (usable view).");

      // 4. Open a dialog -> changes shows only the dialog and its contents.
      await page({ kind: "click", target: { ref: openDlgRef } });
      const afterDialog = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(afterDialog).toContain('[+] dialog "Details":');
      expect(afterDialog).toContain('[+] heading "More info" [level=2]');
      expect(afterDialog).toContain('[+] button "Close dialog"');
      expect(afterDialog).not.toContain("Agree to terms");
      const closeDlgRef = refOf(afterDialog, "Close dialog");
      await page({ kind: "click", target: { ref: closeDlgRef } });
      const afterClose = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(afterClose).toContain('[-] dialog "Details":');

      // 5. Submit form with error -> changes shows invalid field and alert.
      await page({ kind: "click", target: { ref: submitRef } });
      const afterError = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(afterError).toContain('[~] textbox "Title" [invalid]');
      expect(afterError).toContain("[+] alert: Title is required.");
      expect(afterError).not.toContain("Open dialog");

      // 6. After a page load -> changes returns a full snapshot saying so.
      await page({ kind: "goto", url: `${mainUrl}/interactive?reloaded=1` });
      await page({ kind: "eval", code: "await page.waitForLoadState('networkidle'); return true;" });
      const afterLoad = (await page({ kind: "snapshot", view: "usable", changes: true })).text ?? "";
      expect(afterLoad).toMatch(/reloaded or navigated/);
      expect(afterLoad).toContain('button "Open dialog"');

      // 7. Batch with unshown intermediate snapshot: second snapshot diffs against pre-batch shown base.
      const freshAgreeRef = refOf(afterLoad, "Agree to terms");
      const batchRes = await page({
        kind: "batch",
        commands: [
          { kind: "snapshot", view: "usable" },
          { kind: "click", target: { ref: freshAgreeRef } },
          { kind: "snapshot", view: "usable", changes: true },
        ],
      });
      expect(batchRes.batch?.failed).toBeNull();
      expect(batchRes.text).toMatch(new RegExp(`\\[~\\] checkbox "Agree to terms" \\[checked\\].*\\[ref=${freshAgreeRef}\\]`));

      // 8. within: ref scopes to that subtree, and a removed ref fails immediately.
      const fullSnap = (await page({ kind: "snapshot" })).text ?? "";
      const extraRegionRef = refOf(fullSnap, "Extra");
      const withinExtra = (await page({ kind: "snapshot", view: "usable", within: extraRegionRef })).text ?? "";
      expect(withinExtra).toContain('button "Extra button"');
      expect(withinExtra).not.toContain("Agree to terms");

      await page({ kind: "eval", code: "await page.evaluate(() => document.getElementById('section')?.remove());" });
      {
        const t0 = performance.now();
        const err = await page({ kind: "snapshot", within: extraRegionRef }).catch((e: Error) => e);
        expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/take a new snapshot/) });
        expect(performance.now() - t0).toBeLessThan(2000);
      }

      // 9. Every ref in the shortened usable snapshot can be clicked.
      await page({ kind: "goto", url: `${mainUrl}/interactive?clickall=1` });
      await page({ kind: "eval", code: "await page.waitForLoadState('networkidle'); return true;" });
      const clickSnap = (await page({ kind: "snapshot", view: "usable" })).text ?? "";
      const allRefs = [...clickSnap.matchAll(/\[ref=([a-z0-9-]+)\]/g)].flatMap((m) => (m[1] ? [m[1]] : []));
      expect(allRefs.length).toBeGreaterThanOrEqual(7);
      for (const ref of allRefs) {
        await page({ kind: "click", target: { ref } });
      }
      const cardClicks = (await page({ kind: "eval", code: "return await page.evaluate(() => window.cardClicks);" })).value;
      expect(cardClicks).toBe(1);
    } finally {
      await api.call("runs.stop", { params: { id: manual.id } }).catch(() => {});
    }
  }, 120_000);
});
