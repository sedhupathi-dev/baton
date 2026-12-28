/**
 * Example automation: creates listings on a web dashboard (the test site in fixtures/site has one).
 *
 *   baton automation add "$PWD/examples/upload-listing/upload-listing.ts"
 *   baton run upload-listing --profile acct-a --input @listings.json --wait
 *
 * listings.json: { "site": "http://127.0.0.1:4600", "listings": [{ "title": "Brass lamp", "price": 450, "category": "Home > Decor" }] }
 */
import { defineAutomation, type SolvedCheck, seconds } from "@thirailabs/baton";
import { z } from "zod";

const Listing = z.object({ title: z.string().min(1), price: z.number().positive(), category: z.string() });

/** Signed in again: the tab has left the sign-in and code pages (a person signed in from View browser). */
const signedIn: SolvedCheck = async (page) => !/^\/(login|otp)\b/.test(new URL(page.url()).pathname);

/** A 1×1 PNG, so the example needs no image files. */
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");

export default defineAutomation({
  name: "upload-listing",
  describe: "Create listings on the dashboard, one per item",
  // The site comes from the input, so no `sites` here: two runs of this on one profile simply take turns.
  input: z.object({
    site: z.url(),
    listings: z.array(Listing).min(1),
    /** Take a break after this many listings (the browser closes meanwhile); none: no breaks. */
    breakEvery: z.int().positive().optional(),
    /** How long a break is, in seconds (a real automation would use `between(minutes(10), minutes(25))`). */
    breakSeconds: z.number().positive().default(600),
  }),
  state: z.object({ created: z.array(z.string()).default([]), sinceBreak: z.int().default(0) }),
  items: (input) => input.listings,
  // Popups the site shows over any page: closed by their own buttons (never a guess), so the steps never see them.
  // A captcha is for a person: the run waits, and goes on by itself once it's been ticked in View browser.
  screens: {
    "cookie-banner": {
      find: (page) => page.getByRole("region", { name: "Cookies" }),
      close: (banner) => banner.getByRole("button", { name: "Accept all" }),
    },
    announcement: { find: (page) => page.getByRole("dialog", { name: /^Something new/ }), close: "Escape" },
    tour: {
      find: (page) => page.getByRole("dialog", { name: "Welcome tour" }),
      close: (tour) => tour.getByRole("button", { name: "Skip tour" }),
    },
    captcha: {
      find: (page) => page.getByRole("dialog", { name: "Verify you are human" }),
      handover: "The site asks to verify you're human: tick it in View browser",
      until: async (page) => !(await page.getByRole("dialog", { name: "Verify you are human" }).isVisible()),
    },
  },
  start: "open",
  steps: {
    open: {
      describe: "Open the new-listing form",
      run: async ({ page, input, handover }) => {
        page.setDefaultTimeout(seconds(10));
        await page.goto(new URL("/listings/new", input.site).href);
        if (new URL(page.url()).pathname === "/login")
          return handover("Signed out of the site: sign in from View browser", { until: signedIn });
        return "details";
      },
    },
    details: {
      describe: "Fill title, price and category",
      run: async ({ page, item, log, type, pause }) => {
        // After a restart the run goes on in a new, empty tab: start the item from the form again.
        if (!page.url().endsWith("/listings/new")) return "open";
        log.info(`filling ${item.title}`);
        await type(page.getByLabel("Title", { exact: true }), item.title); // key by key, at the run's pace
        await pause();
        await type(page.getByLabel("Price"), String(item.price));
        await page.getByRole("combobox", { name: "Category" }).fill(item.category);
        await page.getByRole("option", { name: item.category, exact: true }).click();
        await page.getByRole("button", { name: "Next" }).click();
        await page.waitForURL("**/listings/new/photo");
        return "photo";
      },
    },
    photo: {
      describe: "Add the photo and submit",
      // Submitting twice would create the listing twice: after a cut-off, check the listings page instead.
      once: {
        outcome: async ({ page, input, item }) => {
          await page.goto(new URL("/listings", input.site).href);
          const listed = await page.getByRole("cell", { name: item.title, exact: true }).count();
          return listed > 0 ? "done" : "open";
        },
      },
      run: async ({ page, screenshot }) => {
        await page.getByLabel("Photo").setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PHOTO });
        await screenshot("photo-added");
        await page.getByRole("button", { name: "Submit listing" }).click();
        return "check";
      },
    },
    check: {
      describe: "Confirm it's live",
      run: async ({ page, input, state, log, rest }) => {
        const notice = await page.getByRole("status").textContent();
        const id = /#(\w+)/.exec(notice ?? "")?.[1];
        if (!id) throw new Error(`no listing number on the page (notice: ${JSON.stringify(notice)})`);
        state.created.push(id);
        log.info(`listing #${id} is live`);
        state.sinceBreak++;
        if (input.breakEvery === undefined || state.sinceBreak < input.breakEvery) return "done";
        state.sinceBreak = 0;
        return rest(seconds(input.breakSeconds), "done"); // a break, then the next listing
      },
    },
  },
  result: (state) => ({ created: state.created }),
  actions: {
    "back-to-form": {
      describe: "Leave whatever page the tab is on and open a fresh new-listing form",
      run: async ({ page, input, log }) => {
        await page.goto(new URL("/listings/new", input.site).href);
        log.info("back on the new-listing form");
      },
    },
  },
});
