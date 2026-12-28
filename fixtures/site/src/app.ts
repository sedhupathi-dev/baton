import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { Html, html, page } from "./html.ts";
import { CATEGORIES, type Draft, type Store, USER } from "./store.ts";

/** A "remember me" cookie: it survives browser restarts, like most real sites' sign-in. */
const SESSION_COOKIE = { path: "/", httpOnly: true, maxAge: 30 * 24 * 60 * 60 } as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The test site: a small web dashboard that misbehaves as the store's scenario says. */
export function createApp(store: Store) {
  const app = new Hono();

  // ---- control API for tests (never slowed down or failed) ----
  app.post("/__scenario", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      return c.json(store.setScenario(body));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.get("/__state", (c) => c.json(store.snapshot()));
  app.post("/__reset", (c) => {
    store.reset();
    return c.json({ ok: true });
  });

  // ---- trouble: latency and random failures on every page ----
  app.use("*", async (c, next) => {
    const s = store.scenario;
    // Only the browser's page requests: a HEAD (baton checking the connection) always gets through.
    if (c.req.method !== "HEAD" && store.takeDrop()) {
      // A dropped connection: the socket closes without an answer.
      (c.env as { incoming?: { socket?: { destroy: () => void } } } | undefined)?.incoming?.socket?.destroy();
      return new Response(null, { status: 503 });
    }
    if (s.latencyMs > 0) await sleep(s.latencyMs);
    if (store.chance(s.failRate))
      return c.html(page("Unavailable", html`<h1>Service temporarily unavailable</h1><p>Please try again.</p>`), 503);
    await next();
  });

  /** Overlays for this page view; counts announcement popups shown. */
  const overlays = (c: Context, { dashboard = false } = {}) => {
    const s = store.scenario;
    const popup = s.popup === "always" || (typeof s.popup === "number" && store.chance(s.popup));
    if (popup) store.popupsShown++;
    return {
      popup,
      cookieBanner: s.cookieBanner && !getCookie(c, "cookies_ok"),
      tour: dashboard && s.tour && !getCookie(c, "tour_done"),
      captcha: s.captcha && !getCookie(c, "captcha_ok"),
    };
  };

  const signedInPage = (c: Context, title: string, body: Html, opts: { dashboard?: boolean } = {}) =>
    c.html(page(title, body, { signedIn: true, overlays: overlays(c, opts) }));

  // ---- sign-in ----
  app.get("/", (c) => c.redirect("/dashboard"));
  app.get("/login", (c) => {
    const expired = c.req.query("expired") === "1";
    const failed = c.req.query("failed") === "1";
    return c.html(
      page(
        "Sign in",
        html`<h1>Sign in</h1>
        ${expired ? html`<p class="notice" role="status">Your session has expired. Please sign in again.</p>` : ""}
        ${failed ? html`<p class="error" role="alert">Wrong username or password.</p>` : ""}
        <form method="post" action="/login">
          <label for="username">Username</label><input id="username" name="username" autocomplete="username">
          <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password">
          <button>Sign in</button>
        </form>`,
        { overlays: { cookieBanner: store.scenario.cookieBanner && !getCookie(c, "cookies_ok") } },
      ),
    );
  });
  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    if (text(form.username) !== USER.name || text(form.password) !== USER.password) return c.redirect("/login?failed=1");
    if (store.scenario.otp) {
      setCookie(c, "otp", store.startOtp(USER.name), { path: "/", httpOnly: true });
      return c.redirect("/otp");
    }
    setCookie(c, "sid", store.startSession(USER.name), SESSION_COOKIE);
    return c.redirect("/dashboard");
  });
  app.get("/otp", (c) =>
    c.html(
      page(
        "Verify",
        html`<h1>Enter the code</h1><p>We sent a 6-digit code to your phone.</p>
        ${c.req.query("failed") === "1" ? html`<p class="error" role="alert">That code is not right.</p>` : ""}
        <form method="post" action="/otp"><label for="code">Code</label><input id="code" name="code" inputmode="numeric"><button>Verify</button></form>`,
      ),
    ),
  );
  app.post("/otp", async (c) => {
    const form = await c.req.parseBody();
    const user = store.finishOtp(getCookie(c, "otp"), text(form.code));
    if (!user) return c.redirect("/otp?failed=1");
    deleteCookie(c, "otp", { path: "/" });
    setCookie(c, "sid", store.startSession(user), SESSION_COOKIE);
    return c.redirect("/dashboard");
  });
  app.post("/logout", (c) => {
    store.endSession(getCookie(c, "sid"));
    deleteCookie(c, "sid", { path: "/" });
    return c.redirect("/login");
  });

  // ---- pages behind sign-in ----
  const requireSession = (c: Context) => {
    const s = store.session(getCookie(c, "sid"));
    if (s === "expired") return { redirect: c.redirect("/login?expired=1") };
    if (!s) return { redirect: c.redirect("/login") };
    return { session: s };
  };

  app.get("/dashboard", (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    return signedInPage(
      c,
      "Dashboard",
      html`<h1>Dashboard</h1><p>${store.listings.length} listings live.</p><p><a href="/listings/new">Create a listing</a></p>`,
      { dashboard: true },
    );
  });

  const listingForm = (draft: Partial<Draft>, errors: Record<string, string>) => {
    const b = store.scenario.variant === "b";
    const err = (k: string) => (errors[k] ? html`<div class="error" role="alert" id="${k}-error">${errors[k]}</div>` : "");
    return html`<h1>New listing</h1>
    <form method="post" action="/listings/new" novalidate>
      <label for="title">${b ? "Listing title" : "Title"}</label><input id="title" name="title" value="${draft.title ?? ""}">${err("title")}
      <label for="price">Price</label><input id="price" name="price" type="number" value="${draft.price ?? ""}">${err("price")}
      <label for="category-input">Category</label>
      <div data-combobox>
        <input id="category-input" role="combobox" aria-expanded="false" aria-controls="category-list" autocomplete="off" value="${draft.category ?? ""}">
        <input type="hidden" name="category" value="${draft.category ?? ""}">
        <ul id="category-list" role="listbox" hidden>${CATEGORIES.map((cat) => html`<li role="option" data-value="${cat}">${cat}</li>`)}</ul>
      </div>${err("category")}
      <button>${b ? "Continue" : "Next"}</button>
    </form>
    <script>${new Html(COMBOBOX_SCRIPT)}</script>`;
  };

  app.get("/listings/new", (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    return signedInPage(c, "New listing", listingForm({}, {}));
  });
  app.post("/listings/new", async (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    const form = await c.req.parseBody();
    const title = text(form.title);
    const price = Number(text(form.price));
    const category = text(form.category);
    const errors: Record<string, string> = {};
    if (!title) errors.title = "Enter a title.";
    if (!(price > 0)) errors.price = "Enter a price above 0.";
    if (!(CATEGORIES as readonly string[]).includes(category)) errors.category = "Choose a category from the list.";
    if (Object.keys(errors).length) {
      return c.html(
        page("New listing", listingForm({ title, category, ...(price > 0 ? { price } : {}) }, errors), { signedIn: true }),
        422,
      );
    }
    r.session.draft = { title, price, category };
    return c.redirect("/listings/new/photo");
  });
  app.get("/listings/new/photo", (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    if (!r.session.draft) return c.redirect("/listings/new");
    return signedInPage(
      c,
      "Add a photo",
      html`<h1>Add a photo</h1><p>For: <b>${r.session.draft.title}</b></p>
      <form method="post" action="/listings/new/photo" enctype="multipart/form-data">
        <label for="photo">Photo</label><input id="photo" name="photo" type="file" accept="image/*">
        ${c.req.query("missing") === "1" ? html`<div class="error" role="alert">Add a photo.</div>` : ""}
        <button>Submit listing</button>
      </form>`,
    );
  });
  app.post("/listings/new/photo", async (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    const draft = r.session.draft;
    if (!draft) return c.redirect("/listings/new");
    const form = await c.req.parseBody();
    const photo = form.photo;
    if (!(photo instanceof File) || photo.size === 0) return c.redirect("/listings/new/photo?missing=1");
    const listing = store.addListing(draft, photo.name);
    delete r.session.draft;
    return c.redirect(`/listings?created=${listing.id}`);
  });
  app.get("/listings", (c) => {
    const r = requireSession(c);
    if (r.redirect) return r.redirect;
    const created = c.req.query("created");
    return signedInPage(
      c,
      "Listings",
      html`<h1>Listings</h1>${created ? html`<p class="notice" role="status">Listing #${created} is live.</p>` : ""}
      <table><thead><tr><th>#</th><th>Title</th><th>Price</th><th>Category</th></tr></thead><tbody>
      ${store.listings.map((l) => html`<tr><td>${l.id}</td><td>${l.title}</td><td>${l.price}</td><td>${l.category}</td></tr>`)}
      </tbody></table>`,
    );
  });

  // ---- pages for live-view and screencast tests (no sign-in) ----
  // A one-time code with one box per digit: each takes one character and passes the focus on. The page goes on far down.
  app.get("/code-boxes", (c) =>
    c.html(
      page(
        "Code boxes",
        html`<h1>Enter the code</h1>
        <div style="display:flex;gap:12px">
          ${[1, 2, 3, 4, 5, 6].map((n) => html`<input aria-label="Digit ${n}" maxlength="1" inputmode="numeric" autocomplete="off" style="width:64px;height:64px;font-size:32px;text-align:center">`)}
        </div>
        <p>Result: <output id="result"></output></p>
        <div style="height:2400px;background:linear-gradient(#e8eefc,#1d4ed8)"></div>
        <script>
          const boxes = [...document.querySelectorAll("main input")];
          boxes.forEach((box, i) => box.addEventListener("input", () => {
            if (box.value) boxes[i + 1]?.focus();
            const code = boxes.map((b) => b.value).join("");
            if (code.length === boxes.length) document.getElementById("result").textContent = "got " + code;
          }));
        </script>`,
      ),
    ),
  );
  app.get("/dialogs", (c) =>
    c.html(
      page(
        "Dialogs",
        html`<h1>Dialogs</h1>
        <button id="alert" onclick="alert('Hello from the page')">Show alert</button>
        <button id="confirm" onclick="document.getElementById('result').textContent = confirm('Delete this draft?') ? 'confirmed' : 'cancelled'">Ask to confirm</button>
        <label for="file">Choose file</label><input id="file" type="file" onchange="document.getElementById('result').textContent = this.files[0]?.name ?? ''">
        <label for="color">Colour</label>
        <select id="color" onchange="document.getElementById('result').textContent = 'colour: ' + this.value">
          <option value="red">Red</option><option value="green">Green</option><option value="blue">Blue</option>
        </select>
        <p><a id="help" href="/clock" target="_blank">Open the clock in a new tab</a></p>
        <p>Result: <output id="result"></output></p>`,
      ),
    ),
  );
  app.get("/live-selection", (c) =>
    c.html(
      page(
        "Selection fixture",
        html`<h1 id="selection-heading">Selection fixture</h1>
        <label for="text-input">Text input</label><input id="text-input" value="input selection">
        <label for="text-area">Text area</label><textarea id="text-area">textarea selection</textarea>
        <iframe id="same-origin" src="/live-selection-frame"></iframe>
        <iframe id="cross-origin" src="about:blank"></iframe>
        <input id="password" type="password" value="private value">
        <div id="open-shadow"></div>
        <div id="generic-closed-shadow"></div>
        <x-closed-shadow id="closed-shadow"></x-closed-shadow>
        <p id="long-selection"></p>
        <script>
          document.querySelector("#open-shadow").attachShadow({ mode: "open" }).innerHTML =
            '<input id="shadow-input" value="open shadow selection"><input id="shadow-password" type="password" value="private open shadow value">';
          let closedPassword;
          customElements.define("x-closed-shadow", class extends HTMLElement {
            constructor() {
              super();
              const root = this.attachShadow({ mode: "closed" });
              closedPassword = document.createElement("input");
              closedPassword.type = "password";
              closedPassword.value = "private closed value";
              root.append(closedPassword);
            }
          });
          const genericClosedPassword = document.createElement("input");
          genericClosedPassword.type = "password";
          genericClosedPassword.value = "private generic closed value";
          document.querySelector("#generic-closed-shadow").attachShadow({ mode: "closed" }).append(genericClosedPassword);
          window.focusGenericClosedPassword = () => {
            genericClosedPassword.focus();
            genericClosedPassword.setSelectionRange(0, genericClosedPassword.value.length);
            if (genericClosedPassword.selectionStart !== 0 || genericClosedPassword.selectionEnd !== genericClosedPassword.value.length)
              throw new Error("generic closed shadow password text was not selected");
          };
          window.focusClosedPassword = () => {
            closedPassword.focus();
            closedPassword.setSelectionRange(0, closedPassword.value.length);
            if (closedPassword.selectionStart !== 0 || closedPassword.selectionEnd !== closedPassword.value.length)
              throw new Error("closed shadow password text was not selected");
          };
        </script>`,
      ),
    ),
  );
  app.get("/live-selection-frame", (c) =>
    c.html(
      page(
        "Frame selection fixture",
        html`<input id="frame-selection" value="same-origin frame selection">
        <input id="frame-password" type="password" value="private frame value">`,
      ),
    ),
  );
  app.get("/download", (c) =>
    c.html(
      page(
        "Download",
        html`<h1>Download</h1>
        <p><a id="file" href="/download/report.txt?n=report">Download the report</a></p>
        <p><a id="first" href="/download/report.txt?n=first">Download the first report</a></p>
        <p><a id="second" href="/download/report.txt?n=second">Download the second report</a></p>`,
      ),
    ),
  );
  app.get("/download/report.txt", (c) =>
    c.text(`report ${c.req.query("n") ?? ""}`.trim(), 200, { "content-disposition": 'attachment; filename="report.txt"' }),
  );
  app.get("/basic-auth", (c) => {
    const expected = `Basic ${btoa(`${USER.name}:${USER.password}`)}`;
    if (c.req.header("authorization") !== expected) {
      return c.text("Authentication required", 401, { "WWW-Authenticate": 'Basic realm="Demo Hub"' });
    }
    return c.html(page("Protected", html`<h1>Protected page</h1><p>Signed in with HTTP basic auth.</p>`));
  });
  app.get("/clock", (c) =>
    c.html(
      page(
        "Clock",
        html`<h1 id="clock" style="font-size:64px;font-variant-numeric:tabular-nums">--:--:--.-</h1>
        <div style="height:12px;background:#1d4ed8;width:30%;animation:slide 1s linear infinite alternate"></div>
        <style>@keyframes slide{from{margin-left:0}to{margin-left:70%}}</style>
        <script>setInterval(()=>{document.getElementById("clock").textContent=new Date().toISOString().slice(11,21)},100)</script>`,
      ),
    ),
  );

  return app;
}

/** A searchable dropdown like many real sites use: a combobox input plus a listbox of options. */
const COMBOBOX_SCRIPT = `
for (const box of document.querySelectorAll("[data-combobox]")) {
  const input = box.querySelector("[role=combobox]");
  const hidden = box.querySelector("input[type=hidden]");
  const list = box.querySelector("[role=listbox]");
  const open = (on) => { list.hidden = !on; input.setAttribute("aria-expanded", String(on)); };
  input.addEventListener("focus", () => open(true));
  input.addEventListener("input", () => {
    hidden.value = "";
    const q = input.value.toLowerCase();
    for (const o of list.children) o.hidden = !o.dataset.value.toLowerCase().includes(q);
    open(true);
  });
  list.addEventListener("mousedown", (e) => {
    const o = e.target.closest("[role=option]");
    if (!o) return;
    e.preventDefault();
    input.value = hidden.value = o.dataset.value;
    open(false);
  });
  input.addEventListener("blur", () => open(false));
}`;
