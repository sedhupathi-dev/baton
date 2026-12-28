# Agent token benchmark

`pnpm bench:agent` measures how many characters an MCP client reads and writes over stdio to complete the same task
four different ways against Baton's fixture site, using a real Baton server, real Chrome on Xvfb, and a real
`baton mcp` process.

**No AI model is called.** Each scenario is a fixed, sensible sequence of MCP tool calls, so the benchmark is free,
offline, and repeatable on any machine that can run Chrome and Xvfb.

## How to run it

```bash
pnpm bench:agent                 # N = 1, 5, 20; prints the table
pnpm bench:agent --json          # machine-readable JSON report
pnpm bench:agent --counts 1      # quick run with N = 1 (~30 s)
```

A full run (`N = 1, 5, 20` across all four scenarios) takes about 3–4 minutes on a typical Linux machine. The script
cleans up its temporary `BATON_HOME`, Baton server, Chrome process, Xvfb display, watchdog, and `baton mcp` process on
exit, error, or Ctrl+C.

## Task and scenarios

Every scenario creates `N` entries on the fixture site (`fixtures/site`), each with a title, a price, a category
choice from a combobox, and an uploaded photo (`N = 1, 5, 20`). Because Baton keeps sign-in sessions in its browser
profiles for both manual runs and automations, **scenarios 1 to 3 all start on an already signed-in profile** (set up
outside the count). Scenario 4 starts signed out so sign-in acts as its one surprise. After each scenario, the
benchmark queries the fixture site's `/__state` endpoint and fails if any expected entry or photo is missing.

1. **Click by click, full pages**: manual run (`takeover_start` on `/listings/new`), one action per `page_act` call
   returning a full page snapshot (`view: "full"`), no needless extra calls, then `takeover_resume`.
2. **Click by click, short pages**: manual run (`takeover_start` on `/listings/new`) using `view: "usable"`,
   `changes: true`, and batched `page_act` calls as well as a careful agent can: entry 1 goes page by page so the
   agent inspects each form, and from entry 2 on (form known, and `page_act` stops at the first command that fails)
   one call handles each entry end to end with a trailing `changes` snapshot.
3. **Automation**: one `run_upload-listing` call runs `examples/upload-listing` (at `brisk` pace so `N = 20` completes
   within one 50 s MCP wait window) to its result.
4. **Automation with one surprise**: profile starts signed out; `run_upload-listing` stops once for takeover, is
   claimed (`takeover_claim`), inspected (`page_snapshot` with `view: "usable"`), fixed in one batched `page_act`,
   resumed (`takeover_resume`), and waited to completion (`runs_wait`). Note: on a real site, an agent following
   Baton's takeover rules would park a sign-in screen for a person rather than typing credentials; the benchmark uses
   the fixture site's demo credentials so the full claim-inspect-fix-resume cycle is measured end to end.

## What is counted (and what is not)

Characters are the measured fact. **Token numbers are estimates** (`Math.round(characters / 4)`), labelled as
estimates everywhere.

- **Counted**:
  - **Fixed cost**: MCP server instructions from `initialize` + JSON-serialized `tools/list` array.
  - **Written**: `JSON.stringify({ name, arguments })` for each `tools/call` sent over stdio.
  - **Read**: sum of `text.length` for every text content block in each `tools/call` result.
  - **Images**: counted separately (not added to text characters); none of the four scenarios take screenshots.
- **Not counted**:
  - JSON-RPC 2.0 envelope (`jsonrpc`, `id`, `method`, `params`/`result`, and content-block wrappers).
  - Base64 bytes of image blocks.
  - User prompt, model reasoning/thinking tokens, final assistant reply, and prompt caching.
- **Totals**:
  - **Once**: every character counted one time (`fixed + written + read`).
  - **Resent**: what a chat-style agent sends in total without prompt caching — on each turn before a tool call, the
    model reads `fixed` plus all prior tool calls and answers and outputs the next call's arguments, plus one final
    turn reading `fixed` plus all calls and answers to produce its reply.

Each scenario is also cross-checked against Baton's server-recorded `run.stats.counts`: the server's `pageCommands`
total must equal the exact number of page commands sent, and the MCP `read` count must cover `pageTextChars` (it is
slightly larger because of untrusted-page framing headers and non-page tool answers).

## Results

Measured on **2026-12-26** (two back-to-back runs: 208.6 s and 202.7 s;
identical call counts across all 12 rows and 0.000 % character difference between runs).

Fixed cost (included in both **Once** and **Resent**): **6,657 chars** (~1,664 est. tok) = 599 instructions +
6,058 tool list.

**Once** is the measured size of the conversation. **Resent** is an upper limit, because most agents use prompt
caching and shorten old answers.

| Entries | Scenario | Calls | Written (chars) | Read (chars) | Once (chars, ~est. tok) | Resent (chars, ~est. tok) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Click by click, full pages | 10 | 1,456 | 8,389 | 16,502 (~4,126 tok) | 128,803 (~32,201 tok) |
| 1 | Click by click, short pages | 5 | 987 | 2,431 | 10,075 (~2,519 tok) | 51,422 (~12,856 tok) |
| 1 | Automation | 1 | 175 | 68 | 6,900 (~1,725 tok) | 13,732 (~3,433 tok) |
| 1 | Automation with one surprise | 6 | 730 | 1,919 | 9,306 (~2,327 tok) | 57,798 (~14,450 tok) |
| 5 | Click by click, full pages | 42 | 7,004 | 44,357 | 58,018 (~14,505 tok) | 1,363,042 (~340,761 tok) |
| 5 | Click by click, short pages | 9 | 3,775 | 5,753 | 16,185 (~4,046 tok) | 115,246 (~28,812 tok) |
| 5 | Automation | 1 | 413 | 84 | 7,154 (~1,789 tok) | 14,224 (~3,556 tok) |
| 5 | Automation with one surprise | 6 | 968 | 1,935 | 9,560 (~2,390 tok) | 59,480 (~14,870 tok) |
| 20 | Click by click, full pages | 162 | 27,812 | 213,899 | 248,368 (~62,092 tok) | 19,384,642 (~4,846,161 tok) |
| 20 | Click by click, short pages | 24 | 14,233 | 24,865 | 45,755 (~11,439 tok) | 619,952 (~154,988 tok) |
| 20 | Automation | 1 | 1,307 | 155 | 8,119 (~2,030 tok) | 16,083 (~4,021 tok) |
| 20 | Automation with one surprise | 6 | 1,862 | 2,009 | 10,528 (~2,632 tok) | 65,822 (~16,456 tok) |

Server-side `run.stats` cross-check (`pageTextChars` / `pageCommands`) for `N = 20`:
- Click by click, full pages: `190,619` chars across `319` page commands (matched `319` sent; vs `213,899` MCP read chars)
- Click by click, short pages: `21,415` chars across `181` page commands (matched `181` sent; vs `24,865` MCP read chars)
- Automation: `0` chars across `0` page commands (matched `0` sent; vs `155` MCP read chars)
- Automation with one surprise: `855` chars across `5` page commands (matched `5` sent; vs `2,009` MCP read chars)

## What this benchmark does not show

- **No mistakes or retries**: each scenario is a written script that takes the shortest sensible path on the first try.
  Real agents sometimes misclick, re-read pages, or recover from wrong turns, which makes this benchmark **generous
  to click by click**.
- **No model thinking or replies**: reasoning tokens and assistant messages between tool calls are not measured.
- **No prompt caching or history compaction**: **Resent** counts every resent prefix character at full weight.
  Providers with prompt caching charge less for cached prefixes, and many agent harnesses trim or summarize older tool
  outputs.
- **Small fixture pages**: `fixtures/site` serves minimal HTML forms. Real production web apps have larger DOMs,
  navigation chrome, and tables, which increases snapshot sizes for click-by-click runs.
- **Up-front automation cost**: writing and maintaining a Playwright automation has a one-time cost before you can
  call `run_<name>`. For a one-off task you will never repeat, clicking through directly can still be cheaper overall;
  automations pay off when a workflow runs repeatedly or across many items.
