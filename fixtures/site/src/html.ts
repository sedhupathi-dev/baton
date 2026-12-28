/** Escapes text for HTML content and attribute values. */
export function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Tagged template that leaves nested `Html` alone and escapes everything else. */
export class Html {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    const part = Array.isArray(v)
      ? v.map((x) => (x instanceof Html ? x.value : esc(x))).join("")
      : v instanceof Html
        ? v.value
        : v === false || v == null
          ? ""
          : esc(v);
    out += part + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2129}
header{display:flex;gap:16px;align-items:center;padding:12px 24px;background:#1d2b4f;color:#fff}
header a{color:#dfe6ff;text-decoration:none} header b{margin-right:auto}
main{max-width:720px;margin:24px auto;padding:0 24px}
label{display:block;font-weight:600;margin:12px 0 4px}
input,button{font:inherit;padding:6px 10px} input{width:100%;box-sizing:border-box}
button{background:#1d4ed8;color:#fff;border:0;border-radius:5px;cursor:pointer;margin-top:14px}
.error{color:#b42318;font-size:13px} .notice{background:#e7f6ec;padding:8px 12px;border-radius:6px}
[role=dialog]{position:fixed;inset:0;background:rgba(10,14,25,.45);display:grid;place-items:center}
[role=dialog]>div{background:#fff;border-radius:10px;padding:20px;width:340px}
#cookies{position:fixed;left:0;right:0;bottom:0;background:#111;color:#eee;padding:12px 24px;display:flex;gap:12px;align-items:center}
[role=listbox]{border:1px solid #ccc;background:#fff;margin:0;padding:0;list-style:none}
[role=option]{padding:6px 10px;cursor:pointer} [role=option]:hover{background:#eef2ff}
table{border-collapse:collapse;width:100%} td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}`;

/** Script that closes overlays and remembers it in a cookie. */
const OVERLAY_SCRIPT = `
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-close]");
  if (!t) return;
  const box = document.getElementById(t.dataset.close);
  if (box) box.remove();
  if (t.dataset.cookie) document.cookie = t.dataset.cookie + "=1; path=/";
});
// The announcement also closes with Escape, as most dialogs do.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.getElementById("announcement")?.remove();
});`;

export type Overlays = { popup?: boolean; cookieBanner?: boolean; tour?: boolean; captcha?: boolean };

export function page(
  title: string,
  body: Html,
  { signedIn = false, overlays = {} }: { signedIn?: boolean; overlays?: Overlays } = {},
): string {
  const nav = signedIn
    ? html`<a href="/dashboard">Dashboard</a><a href="/listings/new">New listing</a><a href="/listings">Listings</a>
       <form method="post" action="/logout" style="margin:0"><button style="margin:0">Sign out</button></form>`
    : html``;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} · Demo Hub</title>
<style>${new Html(STYLE)}</style></head><body>
<header><b>Demo Hub</b>${nav}</header>
<main>${body}</main>
${
  overlays.tour
    ? html`<div role="dialog" aria-modal="true" aria-labelledby="tour-t" id="tour"><div><h2 id="tour-t">Welcome tour</h2>
  <p>Let us show you around your new dashboard.</p><button data-close="tour" data-cookie="tour_done">Skip tour</button></div></div>`
    : ""
}
${
  overlays.popup
    ? html`<div role="dialog" aria-modal="true" aria-labelledby="ann-t" id="announcement"><div><h2 id="ann-t">Something new: bulk pricing is here</h2>
  <p>Set prices for many listings at once from the new Pricing tab.</p>
  <button data-close="announcement">Maybe later</button> <button data-close="announcement">Try it</button></div></div>`
    : ""
}
${
  overlays.captcha
    ? html`<div role="dialog" aria-modal="true" aria-labelledby="cap-t" id="captcha"><div><h2 id="cap-t">Verify you are human</h2>
  <p>We need to check this is really you.</p><button data-close="captcha" data-cookie="captcha_ok">I'm not a robot</button></div></div>`
    : ""
}
${
  overlays.cookieBanner
    ? html`<div id="cookies" role="region" aria-label="Cookies"><span>We use cookies to improve your experience.</span>
  <button data-close="cookies" data-cookie="cookies_ok" style="margin:0">Accept all</button></div>`
    : ""
}
<script>${new Html(OVERLAY_SCRIPT)}</script>
</body></html>`.value;
}
