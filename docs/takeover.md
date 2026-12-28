# Takeovers

When a step fails, calls `handover(reason)`, or meets a screen it doesn't know (or a
[screen](automations.md#popups-and-warning-screens-screens) that asks for one), the run stops with status
**needs takeover**. Its tab stays on that screen, and baton saves a screenshot, the page as text and the error.
Someone takes control, fixes the page, and hands the run back to the script.

**One controller per run.** At any moment exactly one of these controls a run: its script, one person, or one
agent. Everyone else can watch; their clicks and commands are refused until control passes to them.

## In the web UI

1. Runs → the run (or the notification from a [hook](hooks.md)). The run page shows why it stopped, the
   screenshot, the page as text and the log.
2. **Take control**: the browser opens (or **View browser**, to go back to it). The live view's bar says "You're in control"; your clicks and typing go
   to the run's tab. Fix what's wrong: close a popup, fill a field, sign in, type a one-time code.
3. Hand it back:
   - **Resume** (on the run page): the script goes on **in the same tab**, at the step that didn't finish, or at
     a step you choose ("Resume at"). A run held at the end has **Finish** instead: it ends, done, with its result.
   - **Release**: give control back without resuming; the run waits for someone else.
   - **Park**: give up for now. The tab closes and the browser is freed; resume it later (it continues in a new tab
     at the step you choose).
   - **Stop**: end the run.

[Operators](users.md#the-live-view-for-operators) do the same, without the screenshot and the page as text, and see
only the run's tabs. If another tab of the browser is in front, their view says so; **Go to the run's tab** brings
theirs back.

A person keeps control while their page is open; when it closes, control is let go after about two minutes.

To let someone else take over from a link in a chat, use **Copy link**: see
[takeover links](links.md).

## On a phone

A computer is the main way to take over. A phone works too, from a [takeover link](links.md) or signed in, for the
small fix that can't wait: it has been tested with an emulated phone only, not with a real iPhone or Android
keyboard.

While you're in control, the live view fills the window. **Resume** (or **Finish**) is at the top; **Release**,
**Park** and "Resume at…" are in the menu beside it. Sideways, everything is in one row at the top.

- **Tap** to click, twice to double-click, and **hold** to right-click.
- **Drag** to scroll the page. **Pinch**, or use **−** and **+**, to zoom (up to 4×). On a zoomed picture one finger
  moves the picture; the **Pan** / **Scroll** button changes that. **Fit** (or two taps with two fingers) shows the
  whole page again.
- **Type** opens a field and your keyboard. Tap the page's field first, write, then **Send**. A short line of plain
  characters is typed key by key, so a code with one box per digit fills by itself; anything else is pasted in one
  piece. With the field empty, Backspace and Enter act on the page; **⌫**, **Tab** and **↵** always do. **Hide** masks
  what you write. The field is emptied when you send, close it, lose control or lose the connection.
- Scrolling by buttons, right-clicking where you last tapped, copying selected text, downloads and full screen are
  in the browser menu (sideways: in the one menu).

On a tablet the page looks as on a computer, with the zoom buttons and **Type** under the picture.

## Runs that go on by themselves

Some handovers come with a check that tells when they're solved (`until`, see
[automations.md](automations.md#handovers-that-resume-by-themselves-until)): a sign-in, a one-time code, a
captcha. The run page says "Resumes by itself once the problem is solved". Take control, do what's asked in the
live view, and baton notices: the bar says **Solved: resumes by itself in 5 s**. Do nothing and the script goes
on; **Keep control** if there's more to fix (baton checks again once you release the run), or **Resume now**.
While nobody holds the run, it resumes as soon as the check passes; while an agent holds it, it doesn't (the
agent resumes it).

## Taking control of a running script

The live view (or the run page) can take control while the script is working:

- **after this step** (default): the script finishes its current step and stops before the next one;
- **after this item**: it finishes the current item;
- **now**: the current step is cut off at once. It counts as unfinished: on resume it runs again, or, for a
  [`once`](automations.md#steps-that-must-not-run-twice-once) step, its outcome is checked first.

Only one request at a time; it can be cancelled until it's granted.

## Watching

Admins and developers can open a profile's live view. An operator can while they hold a waiting run of the profile,
and sees only that run's tabs ([users.md](users.md#the-live-view-for-operators)): take control first, then **View
browser**. The bar at the top says who controls the tab shown: the script,
a person, an agent, or nobody (a run waiting for someone). Input only goes through while it's you. Tabs that
belong to no run (browsing by hand) are controlled by one viewer at a time; "Take control" moves it to you.

## If nobody comes

A run waiting with nobody in control is parked after `takeoverTimeoutMin` (30 minutes by default; per group or
profile, or "never"), so it doesn't hold a browser for hours. A [hook](hooks.md) on `run.needs_takeover` can call
a person or start an agent.

## For AI agents

Agents do the same through the CLI: `baton takeover claim`, `baton page snapshot|click|fill|…`, `baton resume`.
[agents.md](agents.md) is written for them to read. An agent's claim ends after `claimIdleMin` (30) minutes
without a command; the run then waits again and the takeover hook fires again.

## At the end, and without an automation

- A run started with `--handover-at-end`, or claimed with `--when end`, waits after its last item on its last page
  (browser open) instead of finishing. Nothing went wrong: look around, then `baton resume` finishes it, with its
  result. `--item <n>` runs an item again (it waits at the end again after). Nobody within the takeover timeout:
  it finishes by itself. A `step` or `item` claim that comes during the last step means the end too.
- `baton takeover start <profile> [--url <url>]` opens a tab in the profile's browser as a **manual run** (baton's
  own `manual` automation) and gives you control of it: the page commands work there without an automation of your
  own, e.g. to look at a site while writing one. `baton resume` ends it. Global hooks don't fire for it.
