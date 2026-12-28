# Writing automations

An automation is a TypeScript (or JavaScript) file whose default export is `defineAutomation({ … })`: named
steps, each doing one part of the work and returning the name of the next step. Baton runs the steps in a real
browser tab, saves where it is after every step, and stops for a takeover when a step fails.

```ts
import { defineAutomation, seconds } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "upload-listing",                          // lowercase letters, digits, dashes
  describe: "Create listings on the dashboard, one per item",
  sites: ["app.example.com"],                      // see "Sharing a profile" below
  input: z.object({ listings: z.array(z.object({ title: z.string(), price: z.number() })) }),
  state: z.object({ created: z.array(z.string()).default([]) }),
  items: (input) => input.listings,                // run the steps once per listing
  start: "open",
  steps: {
    open: async ({ page }) => {
      await page.goto("https://app.example.com/listings/new");
      return "fill";
    },
    fill: async ({ page, item }) => {
      await page.getByLabel("Title").fill(item.title);
      await page.getByLabel("Price").fill(String(item.price));
      await page.getByRole("button", { name: "Save" }).click();
      return "check";
    },
    check: async ({ page, state, log }) => {
      const id = await page.getByRole("status").textContent();
      state.created.push(id ?? "");
      log.info(`created ${id}`);
      return "done";                               // this item is done; the next one starts at "open"
    },
  },
  result: (state) => ({ created: state.created }),
});
```

Register it with `baton automation add <file>` (or Automations → Add in the web UI). Baton stores the file's path
and reads it in a separate process; every run loads the current file, so edits apply to the next run without
restarting anything. `baton automation reload <name>` reads the details (steps, input) again after you change them.

## An automations folder

Baton registers files, not folders: an automation file can live anywhere, and one folder can hold any number of
them along with your own modules. What the folder needs is a `node_modules` where Node finds `@thirailabs/baton` and
`zod`. A folder set up from scratch:

```sh
mkdir automations && cd automations
echo '{ "private": true, "type": "module" }' > package.json   # "type": "module": .ts files are ES modules
pnpm add zod                                                  # or npm install zod
pnpm add -D typescript @types/node                            # only to type-check
baton link                                                    # node_modules/@thirailabs/baton → this machine's baton
```

`baton link` links `node_modules/@thirailabs/baton` to the baton installed on this machine, so automations always
use the baton that runs them, also after an update. Installed with Nix (a NixOS module, or `nix profile add`), it
links to a path that stays the same across updates; from a checkout (`node <checkout>/packages/baton/src/bin.ts
link`), to that checkout. Don't list `@thirailabs/baton` in package.json (an install would replace the link); run
`baton link` again if an install removed it. Other npm packages your automations use go in package.json as usual.

### TypeScript

Automation files run with Node's built-in TypeScript support: no build step, and Node removes the types without
checking them. So:

- Plain, erasable TypeScript only: no `enum`, no `namespace`, no constructor parameter properties.
- Import types with `type` (`import { defineAutomation, type InputOf } from "@thirailabs/baton"`), and import your
  own modules with their extension (`import { login } from "./lib/login.ts"`).
- Playwright's `Page`, `Locator` and `BrowserContext` types come from baton, for helper modules:
  `import type { Page } from "@thirailabs/baton"` (the same Playwright version baton runs; no need to install it).

To check types yourself (baton doesn't), a `tsconfig.json` that also catches the two rules above:

```json
{
  "compilerOptions": {
    "target": "es2024",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "lib": ["es2024", "dom"],
    "types": ["node"]
  },
  "include": ["**/*.ts"],
  "exclude": ["node_modules"]
}
```

`pnpm exec tsc` checks the folder. `lib: ["dom"]` is there for code passed to `page.evaluate`, which runs in the page.
Steps, input, state, items and the result are typed from the definition: returning a step name that doesn't exist,
or reading an input field that isn't in the schema, doesn't compile.

### Register and run

```sh
baton automation add ./upload-listing.ts       # its name comes from the file's defineAutomation({ name })
baton run upload-listing --profile acct-a --input @listings.json --wait
```

A file that doesn't load (a syntax error, a missing module) is listed with its error in `baton automation list`;
fix it, then `baton automation reload <name>`. JavaScript files (`.js`, `.mjs`) work the same way, without the
type-checking.

## Steps

- A step is `async (ctx) => next`, or `{ describe, run, … }` with options (below).
- It returns the **name of the next step**, or `"done"`. With `items`, `"done"` moves on to the next item (from
  `start`); after the last item, or without items, the run is done. Returning a step that doesn't exist doesn't
  compile: step names, input, state, item and result are all typed from the definition.
- `describe` texts show in the web UI, the CLI and to agents taking over: write what the step does.
- An error thrown in a step stops the run for a [takeover](takeover.md), with a screenshot, the page as text and
  the error saved.

## Sensitive input: `sensitive()`

Mark an input that holds a password, a one-time code or the like. Baton stores it encrypted, never shows it again and
takes it out of the run's log:

```ts
import { defineAutomation, sensitive } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "sign-in",
  input: z.object({
    user: z.string(),
    password: sensitive(z.string()),
    code: sensitive(z.string()).optional(),
  }),
  start: "open",
  steps: {
    open: async ({ page, input }) => {
      await page.goto("https://app.example.com/sign-in");
      await page.getByLabel("User").fill(input.user);
      await page.getByLabel("Password").fill(input.password);
      return "done";
    },
  },
});
```

- It works on a text, a number or a whole object, also inside `optional`, `nullable`, `default`, arrays and nested
  objects. The script gets the real values in `ctx.input`.
- Where it's unclear whether a value is marked (a union with a marked branch, a value of another shape than the
  schema's, a field the schema doesn't name next to marked ones), it's encrypted too.
- Put `sensitive()` on the value as it comes in. A mark behind a transform (`z.string().pipe(sensitive(…))`) or in a
  `z.set` or `z.map` would be lost, so the automation doesn't load and says why.
- **Reload the automation after adding a mark:** what gets encrypted comes from the schema Baton read last.
- Everywhere else the value reads `[sensitive]`. "Run again" (and `inputFrom: <run id>` in the API) starts a new run of
  the same automation with it, without sending it out; agent tokens can't.
- In the web UI's start form, a marked text in an object gets its own password field. Marked values in lists are typed
  into the JSON.
- What's protected, and what isn't: [secrets](secrets.md#sensitive-inputs). For a value you use again and again, a
  [stored secret](secrets.md) is better.

## What a step gets (`ctx`)

| | |
|---|---|
| `page`, `context` | Playwright: the run's own tab, and the browser's context. Other tabs of the profile aren't touched. |
| `input` | The run's input, checked against the `input` schema. |
| `state` | Your data, saved after every step and checked against the `state` schema. Give every field a default: a run starts from `state.parse({})`. |
| `item`, `itemIndex` | The current item and its position (with `items`). |
| `log.info/warn/error(text)` | Lines in the run's log. |
| `screenshot(name)` | Saves `<name>.png` in the run's folder, with [secrets covered](secrets.md#pictures); none if that fails (the log says why). Names starting with `agent-` are refused. |
| `wait(duration)` | A pause; the run keeps its browser. Stopping the run ends it early. |
| `rest(duration, next)` | A break that gives the browser back (below). Use as `return rest(…)`. |
| `handover(reason, { until })` | Stops for a takeover on purpose, e.g. on a sign-in screen. Use as `return handover("…")`. With `until`, the run goes on by itself once it's solved ([below](#handovers-that-resume-by-themselves-until)). |
| `type(field, text)` | Types into a field key by key at the run's [pace](#pace), replacing what's there. |
| `pause()` | A short pause between actions at the run's pace, now and then a longer one. |
| `pace` | The run's pace: `brisk`, `normal` or `careful`. |
| `restartItem(reason)` | Starts the current item over from `start`. |
| `signal` | Aborted when the run is stopped; pass it to long waits of your own. |
| `secret(name)` | Fetches a stored secret for the run's profile (including secrets without `sites`). Also available in takeover actions. A script can do anything with the value, so never log or return it. |
| `run` | `{ id, profile }`. |

Durations are typed values, never strings: `ms(500)`, `seconds(5)`, `minutes(2)`, `hours(1)`. For random ones,
`between(minutes(10), minutes(25))` picks one duration, and `randomInt(8, 12)` one whole number.

## Popups and warning screens: `screens`

Sites show things over any page: a cookie banner, a "what's new" dialog, a captcha. List them once, and every
step is protected from them:

```ts
screens: {
  "cookie-banner": {
    find: (page) => page.getByRole("region", { name: "Cookies" }),
    close: (banner) => banner.getByRole("button", { name: "Accept all" }),  // the exact control: never guess
  },
  announcement: { find: (page) => page.getByRole("dialog", { name: /^Something new/ }), close: "Escape" },
  captcha: {
    find: (page) => page.getByRole("dialog", { name: "Verify you are human" }),
    handover: "The site asks to verify you're human",
    until: async (page) => !(await page.getByRole("dialog", { name: "Verify you are human" }).isVisible()),
  },
},
```

- A screen has `close` (a function returning the control to click, or `"Escape"`) or `handover` (the reason),
  never both. Names use lowercase letters, digits and dashes.
- **Close:** baton clicks it and the step goes on. Each time is a line in the log ("closed announcement (3rd
  time)"), with a picture (`screen-<name>-<n>.png`) the first 3 times per run. If it's still there 5 s later, the
  step stops for a takeover ("cookie-banner didn't close").
- **Hand over:** the step stops for a takeover at once, instead of failing on a timeout later, with the usual
  screenshot of what was on screen. The action that ran into the screen never goes on.
- Playwright checks for screens before each action and assertion of a step (click, fill, `expect`, `waitFor`…),
  not in between: a screen that shows while a step only waits is handled at its next action.
- Screens are watched in every step, also after a resume or a rest; not while someone holds a takeover.
- The Automations page and `baton automation show` list them.

## Handovers that resume by themselves: `until`

Some takeovers have a clear sign they're solved: a person signs in or types a code in View browser, ticks a
captcha. Give the handover an `until` check, and the run goes on with no Resume click:

```ts
open: async ({ page, input, handover }) => {
  await page.goto(input.site);
  if (page.url().includes("/login"))
    return handover("Signed out: sign in from View browser", { until: async (page) => !page.url().includes("/login") });
  return "details";
},
```

- While the run waits, baton checks `until(page)` every 2 s (a check that throws or takes over 5 s counts as "not
  yet"). Once it's true, the run resumes at the step that stopped, which runs again from its start.
- `until` only looks at the page: it must never click or type.
- It's checked while nobody holds the run, and while a person holds it in the web UI (they usually need control to
  type). Then the live view says "Solved: resumes by itself in 5 s", with **Keep control** and **Resume now**.
  Keeping control stops the checks until the run is released. It isn't checked while an agent holds the run: the
  agent resumes it itself.
- The `run.needs_takeover` event says `resumesWhenSolved: true`, so a hook can wait a little before calling for
  help ([hooks.md](hooks.md)).
- The checks stop when the run is resumed, parked or stopped, or its browser closes. After a server restart they
  don't start again: resume the run by hand.

## When the connection drops: `network`

A step that fails because the connection dropped doesn't stop for a takeover: baton waits, checks that the
connection works again, and runs the step again from its start in the same tab.

```ts
network: { retryAfter: [seconds(30), minutes(2), minutes(5)], offlineUpTo: minutes(30) },  // the defaults
steps: {
  report: { network: false, run: … },  // this step stops for a takeover instead
},
```

- A dropped connection is one of Chrome's connection errors (`net::ERR_INTERNET_DISCONNECTED`,
  `ERR_NAME_NOT_RESOLVED`, `ERR_CONNECTION_RESET`, `ERR_EMPTY_RESPONSE`, `ERR_TIMED_OUT` and the like), or a
  Playwright timeout while the connection check fails too. A timeout while the site answers is an ordinary
  failure.
- On a profile with a [proxy](settings.md#a-proxy-for-a-profile), `ERR_TUNNEL_CONNECTION_FAILED` counts too, and the
  connection check goes through the browser.
- The connection check asks each of the automation's `sites` (any answer below 500 counts); without sites, the site
  the tab was on. `network: { check: "https://…" }` sets a URL of your own.
- Each entry of `retryAfter` is one more try. Before each, baton waits for the connection up to `offlineUpTo`.
  Meanwhile the run stays running and keeps its browser; the runs list shows "connection dropped at 10:42 · try
  2 of 3 at 10:44", and stop and take control work as usual.
- A [`once`](#steps-that-must-not-run-twice-once) step asks its `outcome` before it runs again; `once: true` stops
  for a takeover instead, since baton can't know whether it happened.
- When the tries run out, or the connection stays down, the run stops for a takeover with the error.
- `network: false` on the automation turns it off for every step.

## Pace

`type` and `pause` move like a person working through a form. How fast is the run's pace: the automation's
`pace` (default `normal`), or the one a run is started with (`baton run … --pace careful`, the Start run form, the
API).

| Pace | Between keys | `pause()` | Now and then a longer pause | For |
|---|---|---|---|---|
| `brisk` | 20–60 ms | 0.2–0.7 s | 1–3 s, 8 % of the time | dry runs, tests |
| `normal` | 70–220 ms | 0.4–1.5 s | 2–7 s, 12 % | everyday runs |
| `careful` | 80–250 ms | 0.6–2 s | 3–9 s, 15 % | a new profile, the days after a warning |

Text longer than 40 characters is filled in one go, the way people paste a long description. `wait` and `rest`
keep the exact durations you give: the pace never scales them. Gaps between items are yours:
`wait(between(seconds(20), seconds(90)))`.

## Starting an item over

Some failures are fixed by starting the item again (a form that loaded broken):

```ts
cover: {
  restartOn: /form loaded broken/,       // a thrown error matching this starts the item over…
  run: async ({ page, restartItem }) => {
    if (await page.getByText("Something went wrong").isVisible()) restartItem("the page errored"); // …or ask directly
    return "details";
  },
},
```

Each item may start over `restartLimit` times (default 1); after that the run stops for a takeover.

## Steps that must not run twice (`once`)

A submit, a payment, a count: if the run was cut off inside such a step (a crash, a restart, a power cut, or a
person taking control "now"), repeating it blindly could do it twice. Mark it `once`:

```ts
submit: {
  once: {
    // Asked before the step runs again: did it already happen? Return the step to go on with, or null to run it again.
    outcome: async ({ page, item }) => ((await isListed(page, item.title)) ? "check" : null),
  },
  run: async ({ page }) => { await page.getByRole("button", { name: "Submit" }).click(); return "check"; },
},
```

`once: true` (without `outcome`) never repeats the step by itself: the run stops for a takeover instead, and a
person decides where to resume.

## Breaks: `rest`

```ts
check: async ({ state, rest }) => {
  state.sinceBreak++;
  if (state.sinceBreak < state.breakAfter) return "done";
  state.sinceBreak = 0;
  state.breakAfter = randomInt(8, 12);                       // the next break after 8–12 more items
  return rest(between(minutes(10), minutes(25)), "done");    // a break, then the next item
},
```

`rest(duration, next)`: the run becomes **resting**, its process ends, its tab closes, and the browser closes too
unless another run or a viewer is using it (like a person stepping away; the browser slot is free for other
profiles). When the time is up it's queued again and continues at `next` in a fresh tab and browser: a step name
continues this item there, `"done"` goes on with the next item. Write the step after a rest so it starts from a
fresh page (go to the URL first). For a short pause that keeps the browser, use `wait(duration)`.

## After a restart

If baton restarts while a run is running (or the machine loses power), the run is queued again and continues from
its last finished step, in a new tab. The step that was cut off runs again (or its `once` outcome is asked). So a
step that needs a certain page should check where it is, e.g. `if (!page.url().endsWith("/new")) return "open";`.

## Sharing a profile: `sites`

`sites` lists the domains the automation works on (a URL works too; its host is used). With the group's default
rule, `one-per-site`, two runs on one profile run side by side when their sites don't overlap (each in its own
tab), and wait for each other when they share a domain. Without `sites`, an automation counts as its own site:
two runs of it on one profile take turns. See [running.md](running.md#sharing-a-profile).

Downloads work with Playwright's own API (`page.waitForEvent("download")`, then `download.saveAs(path)`), also with
two runs in one browser at once: each run's `download` event is its own tab's file. A profile's browser saves into
`BATON_HOME/downloads/<profile id>/` (named by the download's id; emptied when the browser opens), so save the file
where you need it before the run ends.

## Actions: commands for a takeover

```ts
actions: {
  "discard-draft": {
    describe: "Discard the open form and go back to the list",
    run: async ({ page, item, log }) => { /* … */ },
  },
},
```

Whoever holds a takeover can run them: the web UI, or `baton page action <run> discard-draft`. They get the
run's tab, input, item and state (read-only).

## Hooks that come with the automation

```ts
hooks: [{ on: ["run.needs_takeover"], command: "/home/me/bin/takeover-agent" }],
```

They run alongside the global hooks and the run's own; see [hooks.md](hooks.md).

## The result

`result: (state, input) => …` is what a finished run hands back: shown by `baton runs show`, returned by the API,
and typed for scripts that use `startRun` ([running.md](running.md#from-a-script)).

## Tips

- Prefer `getByRole`, `getByLabel` and `getByText` to CSS selectors: they survive page changes better, and the
  page snapshot (`baton page snapshot`) uses the same names.
- Set `page.setDefaultTimeout(seconds(10))` in the first step: Playwright's default (30 s) makes every unexpected
  screen a long wait before the takeover.
- The run log has a line for each page the tab moves to (`page → app.example.com/listings/new`): when a step
  fails, it shows where the page went.
- Keep business logic (what to do, limits, reports) in your own code and input; keep the automation about the
  pages.
- Exploring a site before writing steps: `baton takeover start <profile> --url <url>` opens a tab you control, so
  `baton page snapshot` shows the roles and names to use ([takeover.md](takeover.md#at-the-end-and-without-an-automation)).
- Checking a new automation: run it once with `--handover-at-end`. It waits on its last page with the browser open,
  so you (or an agent) can see where it ended before `baton resume` finishes it.
