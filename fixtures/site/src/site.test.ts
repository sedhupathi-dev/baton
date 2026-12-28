import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FixtureSite, startFixtureSite } from "./index.ts";
import { seededRandom } from "./rng.ts";

/** A tiny client that keeps cookies and doesn't follow redirects, so tests see each hop. */
function client(base: string) {
  const jar = new Map<string, string>();
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(base + path, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair = ""] = c.split(";");
      const [k = "", v = ""] = pair.split("=");
      if (/Max-Age=0|expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k);
      else jar.set(k, v);
    }
    return res;
  };
  const form = (path: string, data: Record<string, string>) => send(path, { method: "POST", body: new URLSearchParams(data) });
  const signIn = () => form("/login", { username: "demo", password: "demo123" });
  return { send, form, signIn, jar };
}

let site: FixtureSite;
beforeEach(async () => {
  site = await startFixtureSite();
});
afterEach(() => site.stop());

describe("sign-in", () => {
  it("signs in and reaches the dashboard", async () => {
    const c = client(site.url);
    expect((await c.signIn()).headers.get("location")).toBe("/dashboard");
    const res = await c.send("/dashboard");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<h1>Dashboard</h1>");
  });
  it("rejects a wrong password", async () => {
    const res = await client(site.url).form("/login", { username: "demo", password: "x" });
    expect(res.headers.get("location")).toBe("/login?failed=1");
  });
  it("asks for a code when OTP is on", async () => {
    site.scenario({ otp: true });
    const c = client(site.url);
    expect((await c.signIn()).headers.get("location")).toBe("/otp");
    expect((await c.form("/otp", { code: "000000" })).headers.get("location")).toBe("/otp?failed=1");
    expect((await c.form("/otp", { code: "123456" })).headers.get("location")).toBe("/dashboard");
  });
  it("expires sessions after sessionTtlMs", async () => {
    site.scenario({ sessionTtlMs: 50 });
    const c = client(site.url);
    await c.signIn();
    expect((await c.send("/dashboard")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect((await c.send("/dashboard")).headers.get("location")).toBe("/login?expired=1");
  });
  it("sends signed-out visitors to the login page", async () => {
    expect((await client(site.url).send("/listings")).headers.get("location")).toBe("/login");
  });
});

describe("listing flow", () => {
  const submit = async (c: ReturnType<typeof client>) => {
    const body = new FormData();
    body.set("photo", new File([new Uint8Array([1, 2, 3])], "diya.png", { type: "image/png" }));
    return c.send("/listings/new/photo", { method: "POST", body });
  };

  it("creates a listing in two steps", async () => {
    const c = client(site.url);
    await c.signIn();
    const step1 = await c.form("/listings/new", { title: "Brass diya", price: "249", category: "Home > Decor" });
    expect(step1.headers.get("location")).toBe("/listings/new/photo");
    expect((await submit(c)).headers.get("location")).toBe("/listings?created=1");
    expect(site.state().listings).toMatchObject([
      { id: "1", title: "Brass diya", price: 249, category: "Home > Decor", photo: "diya.png" },
    ]);
    expect(await (await c.send("/listings")).text()).toContain("Brass diya");
  });
  it("shows field errors and keeps the values", async () => {
    const c = client(site.url);
    await c.signIn();
    const res = await c.form("/listings/new", { title: "Brass diya", price: "0", category: "Nope" });
    expect(res.status).toBe(422);
    const page = await res.text();
    expect(page).toContain("Enter a price above 0.");
    expect(page).toContain("Choose a category from the list.");
    expect(page).toContain('value="Brass diya"');
  });
  it("variant b renames the button and the title label", async () => {
    const c = client(site.url);
    await c.signIn();
    expect(await (await c.send("/listings/new")).text()).toContain("<button>Next</button>");
    site.scenario({ variant: "b" });
    const page = await (await c.send("/listings/new")).text();
    expect(page).toContain("<button>Continue</button>");
    expect(page).toContain(">Listing title</label>");
  });
});

describe("trouble switches", () => {
  it("shows the announcement popup always, never, or by seeded chance", async () => {
    const c = client(site.url);
    await c.signIn();
    expect(await (await c.send("/dashboard")).text()).not.toContain("bulk pricing");
    site.scenario({ popup: "always" });
    expect(await (await c.send("/dashboard")).text()).toContain('id="announcement"');

    site.scenario({ popup: 0.5, seed: 7 });
    const expected = (() => {
      const r = seededRandom(7);
      return Array.from({ length: 6 }, () => r() < 0.5);
    })();
    const seen: boolean[] = [];
    for (let i = 0; i < 6; i++) seen.push((await (await c.send("/dashboard")).text()).includes('id="announcement"'));
    expect(seen).toEqual(expected);
  });
  it("hides the cookie banner once accepted", async () => {
    site.scenario({ cookieBanner: true });
    const c = client(site.url);
    expect(await (await c.send("/login")).text()).toContain('aria-label="Cookies"');
    c.jar.set("cookies_ok", "1");
    expect(await (await c.send("/login")).text()).not.toContain('aria-label="Cookies"');
  });
  it("shows the captcha on signed-in pages until it's ticked", async () => {
    const c = client(site.url);
    await c.signIn();
    site.scenario({ captcha: true });
    expect(await (await c.send("/dashboard")).text()).toContain("Verify you are human");
    c.jar.set("captcha_ok", "1");
    expect(await (await c.send("/dashboard")).text()).not.toContain("Verify you are human");
  });

  it("drops the connections of page requests for a while, never the control API or a HEAD", async () => {
    site.scenario({ offlineForMs: 300 });
    await expect(fetch(`${site.url}/login`)).rejects.toThrow();
    expect((await fetch(`${site.url}/__state`)).status).toBe(200);
    expect((await fetch(`${site.url}/login`, { method: "HEAD" })).status).toBe(200);
    await expect(fetch(`${site.url}/login`)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 350));
    expect((await fetch(`${site.url}/login`)).status).toBe(200);
    expect(site.state().dropped).toBe(2);
  });

  it("fails pages at failRate 1 but never the control API", async () => {
    site.scenario({ failRate: 1 });
    expect((await fetch(`${site.url}/login`)).status).toBe(503);
    expect((await fetch(`${site.url}/__state`)).status).toBe(200);
  });
  it("adds latency", async () => {
    site.scenario({ latencyMs: 120 });
    const t = Date.now();
    await fetch(`${site.url}/login`);
    expect(Date.now() - t).toBeGreaterThanOrEqual(110);
  });
  it("rejects invalid switches over HTTP", async () => {
    const res = await fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"popup":"sometimes"}',
    });
    expect(res.status).toBe(400);
  });
  it("resets everything", async () => {
    site.scenario({ popup: "always" });
    await (await fetch(`${site.url}/__reset`, { method: "POST" })).json();
    expect(site.state().scenario.popup).toBe("never");
  });
});

describe("other pages", () => {
  it("protects /basic-auth with HTTP basic auth", async () => {
    expect((await fetch(`${site.url}/basic-auth`)).status).toBe(401);
    const ok = await fetch(`${site.url}/basic-auth`, { headers: { authorization: `Basic ${btoa("demo:demo123")}` } });
    expect(ok.status).toBe(200);
  });
  it("serves the dialogs and clock pages", async () => {
    const dialogs = await (await fetch(`${site.url}/dialogs`)).text();
    expect(dialogs).toContain("Ask to confirm");
    expect(dialogs).toContain('<select id="color"');
    expect(dialogs).toContain('target="_blank"');
    expect((await fetch(`${site.url}/clock`)).status).toBe(200);
  });
});
