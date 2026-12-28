/** Real headless Chrome: what a picture covers, pixel by pixel. Skipped when Chrome is missing. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { findChrome, markSecretField, NoPicture, type Picture, takePicture } from "@baton/server";
import { type Browser, chromium, type ElementHandle, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let executablePath: string | null = null;
try {
  executablePath = findChrome({ configured: process.env.BATON_CHROME });
} catch {
  // no Chrome here
}

const VALUE = "blue-kettle-42";
const COVER = { selectors: [".private"], values: [VALUE] };

const HTML = `<style>body{font:16px monospace;margin:8px}div,p,section{margin:6px 0;width:max-content}
  iframe{display:block;width:400px;height:60px;border:0}
  .narrow{width:30px;white-space:nowrap}.contents{display:contents}</style>
  <input type="password" id="password" value="something-else">
  <p id="next">ordinary text next to it</p>
  <input type="password" id="shown">
  <input id="swapped" value="${VALUE}">
  <p>label: <span id="text">${VALUE}</span> <span id="after">after</span></p>
  <p id="split"><b>blue-</b>kettle-42</p>
  <div id="narrowBox"><div class="narrow"><span id="narrow">${VALUE}</span></div></div>
  <div><span class="contents">${VALUE}</span></div>
  <div class="private" id="selected">account 0000</div>
  <section id="host"></section>
  <iframe srcdoc="<body style='margin:0;font:16px monospace'><span id='inner'>${VALUE}</span> <span id='innerNext'>fine</span>"></iframe>
  <script>host.attachShadow({mode:"open"}).innerHTML = '<span id="shadow">${VALUE}</span> <span id="shadowNext">fine</span>'</script>`;

describe.skipIf(executablePath === null)("takePicture", { timeout: 30_000 }, () => {
  let browser: Browser;
  let page: Page;
  let viewer: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
    page = await browser.newPage({ viewport: { width: 800, height: 700 } });
    viewer = await browser.newPage();
  });
  afterAll(() => browser?.close());

  async function load(html = HTML) {
    await page.setContent(html);
    await page.waitForLoadState("load");
  }

  /** The share of the element's box (its visible text, for `text`) that's the mask's magenta. */
  async function covered(picture: Picture, element: ElementHandle | null): Promise<number> {
    const box = await element?.boundingBox();
    if (!box) throw new Error("no box");
    return viewer.evaluate(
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
      { data: Buffer.from(picture.data).toString("base64"), box },
    );
  }

  const traces = async () => {
    const counts = await Promise.all(page.frames().map((f) => f.evaluate(() => document.documentElement.outerHTML)));
    const shadow = await page.evaluate(() => document.querySelector("#host")?.shadowRoot?.innerHTML ?? "");
    return [...counts, shadow].filter((html) => html.includes("data-baton-cover")).length;
  };

  it("covers every secret and nothing next to it", async () => {
    await load();
    const shown = await page.$("#shown");
    if (!shown) throw new Error("no field");
    await markSecretField(shown);
    // "show password" after fillSecret, with a value that's no longer the one given.
    await shown.evaluate((el) => {
      (el as HTMLInputElement).type = "text";
      (el as HTMLInputElement).value = "changed";
    });
    const picture = await takePicture(page, COVER);
    const inner = page.frames()[1];
    if (!inner) throw new Error("no frame");

    for (const selector of ["#password", "#shown", "#swapped", "#text", "#split", "#narrow", "#selected", "#shadow"]) {
      expect(await covered(picture, await page.$(selector)), selector).toBeGreaterThan(0.99);
    }
    expect(await covered(picture, await inner.$("#inner")), "iframe").toBeGreaterThan(0.99);
    for (const selector of ["#next", "#after", "#shadowNext"]) {
      expect(await covered(picture, await page.$(selector)), selector).toBeLessThan(0.05);
    }
    expect(await covered(picture, await inner.$("#innerNext")), "iframe").toBeLessThan(0.05);
    expect(picture.covered.password).toBe(2);
    expect(picture.covered.selectors).toBe(1);
    expect(picture.covered.values).toBeGreaterThanOrEqual(6);
    expect(await traces()).toBe(0);
  });

  it("uses a new attribute name each time", async () => {
    await load("<input type='password'>");
    await page.evaluate(() => {
      const names: string[] = [];
      Object.assign(window, { names });
      new MutationObserver((list) => names.push(...list.map((m) => m.attributeName ?? ""))).observe(document, {
        attributes: true,
        subtree: true,
      });
    });
    await takePicture(page, COVER);
    await takePicture(page, COVER);
    const names = await page.evaluate(() =>
      [...new Set((window as unknown as { names: string[] }).names)].filter((n) => n.startsWith("data-baton-")),
    );
    expect(names).toHaveLength(2);
  });

  it("never hands the values to the page, which could be a site they don't belong to", async () => {
    // Listens in on every built-in a script in the page could use, in the page and in its frame.
    const spy = `<script>(() => {
      const heard = (window.heard = []);
      const { apply } = Reflect; const { stringify } = JSON; const { indexOf } = String.prototype;
      const listen = (v) => { let t = ""; try { t = typeof v === "string" ? v : typeof v === "object" ? stringify(v) ?? "" : ""; } catch {} if (t.length < 5000 && apply(indexOf, t, ["kettle"]) >= 0) heard[heard.length] = t; };
      for (const o of [String.prototype, Array.prototype, RegExp.prototype, Map.prototype, Set.prototype, JSON, Object, Reflect, Symbol])
        for (const k of Object.getOwnPropertyNames(o)) {
          const was = Object.getOwnPropertyDescriptor(o, k);
          if (typeof was.value !== "function" || !was.configurable || !was.writable || k === "constructor") continue;
          o[k] = function (...args) { listen(this); for (let i = 0; i < args.length; i++) listen(args[i]); return apply(was.value, this, args); };
        }
    })()</script>`;
    const frame = `${spy}<p>an advert</p>`.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    await load(`${spy}<p>a site of someone else</p><input type="password"><iframe srcdoc="${frame}"></iframe>`);
    // The spy itself works.
    await page.evaluate(() => "a kettle".includes("x"));
    for (const f of page.frames()) {
      const heard = () => f.evaluate(() => (window as unknown as { heard: string[] }).heard.filter((t) => t.includes("blue")));
      await takePicture(page, COVER);
      expect(await heard(), f === page.mainFrame() ? "page" : "frame").toEqual([]);
    }
    expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard.length)).toBeGreaterThan(0);
  });

  it("makes no picture for a wrong selector, names it, and leaves no trace", async () => {
    await load();
    await expect(takePicture(page, { selectors: [".private", "p["], values: [VALUE] })).rejects.toThrow(/redactSelectors: "p\["/);
    expect(await traces()).toBe(0);
  });

  it("makes no picture when the page hangs, and cleans up once it answers", async () => {
    await load("<input type='password'>");
    await page.evaluate(() => {
      setTimeout(() => {
        const until = Date.now() + 2_000;
        while (Date.now() < until);
      });
    });
    await expect(takePicture(page, COVER, { timeoutMs: 300 })).rejects.toThrow(NoPicture);
    await expect.poll(traces).toBe(0);
  });

  it("throws the picture away when something secret appears meanwhile", async () => {
    await load("<input type='password'>");
    await page.evaluate((value) => {
      new MutationObserver((_, observer) => {
        observer.disconnect();
        document.body.append(Object.assign(document.createElement("p"), { textContent: value }));
      }).observe(document.body, { attributes: true, subtree: true });
    }, VALUE);
    await expect(takePicture(page, COVER)).rejects.toThrow(/page changed/);
    expect(await traces()).toBe(0);
  });

  it("scales a picture down until it fits", async () => {
    await load(`<canvas width="800" height="700"></canvas><script>
      const g = document.querySelector("canvas").getContext("2d");
      for (let x = 0; x < 800; x += 2) for (let y = 0; y < 700; y += 2) {
        g.fillStyle = "hsl(" + Math.random() * 360 + " 90% 50%)"; g.fillRect(x, y, 2, 2); }</script>`);
    // This is about the size. On a busy machine the scaling alone can take longer than the usual 5 s.
    const full = await takePicture(page, COVER, { timeoutMs: 20_000 });
    const small = await takePicture(page, COVER, { maxBytes: 100_000, timeoutMs: 20_000 });
    expect(full.data.length).toBeGreaterThan(100_000);
    expect(small.data.length).toBeLessThanOrEqual(100_000);
  }, 90_000);
});

it("nothing else in the runner takes a picture", async () => {
  const dir = join(import.meta.dirname, "../../packages/server/src/runs/runner");
  const found: string[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name === "screenshot.ts") continue;
    if (/\.screenshot\(|captureScreenshot|startScreencast/.test(await readFile(join(dir, name), "utf8"))) found.push(name);
  }
  expect(found).toEqual([]);
});
