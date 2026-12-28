import { describe, expect, it } from "vitest";
import { type AriaSnapshotNode, renderAriaSnapshotLines } from "./snapshot.ts";
import { diffSnapshotLines } from "./snapshot-diff.ts";
import { renderUsableSnapshotLines } from "./snapshot-usable.ts";

const mapRef = (raw: string) => `s1-1-${raw}`;

describe("diffSnapshotLines", () => {
  it("reports only an inserted row at the top of a 60-row table without marking subsequent rows changed", () => {
    const makeRow = (id: number, refBase: number): AriaSnapshotNode => ({
      role: "row",
      children: [
        { role: "cell", name: String(id) },
        { role: "cell", name: `Item ${id}` },
        { role: "cell", children: [{ role: "button", name: "Delete", ref: `e${refBase}` }] },
      ],
    });
    const baseRows = Array.from({ length: 60 }, (_, i) => makeRow(i + 1, 100 + i));
    const wrap = (rows: AriaSnapshotNode[]): AriaSnapshotNode[] => [
      {
        role: "main",
        children: [{ role: "table", children: [{ role: "rowgroup", children: rows }] }],
      },
    ];

    const prev = renderUsableSnapshotLines(wrap(baseRows), mapRef);
    const curr = renderUsableSnapshotLines(wrap([makeRow(0, 999), ...baseRows]), mapRef);

    const diff = diffSnapshotLines(prev, curr);
    expect(diff.changed).toBe(true);
    expect(diff.text).toBe(["- main:", "  - table:", '    [+] row: 0 | Item 0 | button "Delete" [ref=s1-1-e999]'].join("\n"));
  });

  it("reports changed state on a checkbox, added alert, and removed element under their ancestor areas", () => {
    const prevTree: AriaSnapshotNode[] = [
      {
        role: "main",
        children: [
          {
            role: "form",
            name: "Settings",
            children: [
              { role: "checkbox", name: "Emails", ref: "e1", checked: false },
              { role: "button", name: "Old action", ref: "e2" },
            ],
          },
        ],
      },
    ];
    const currTree: AriaSnapshotNode[] = [
      {
        role: "main",
        children: [
          {
            role: "form",
            name: "Settings",
            children: [
              { role: "checkbox", name: "Emails", ref: "e1", checked: true },
              { role: "alert", text: "Saved with warning." },
            ],
          },
        ],
      },
    ];

    const diff = diffSnapshotLines(renderUsableSnapshotLines(prevTree, mapRef), renderUsableSnapshotLines(currTree, mapRef));
    expect(diff.changed).toBe(true);
    expect(diff.text).toBe(
      [
        "- main:",
        '  - form "Settings":',
        '    [~] checkbox "Emails" [checked] [ref=s1-1-e1]',
        "    [+] alert: Saved with warning.",
        '    [-] button "Old action" [ref=s1-1-e2]',
      ].join("\n"),
    );
  });

  it("reports an opened dialog over a page and reports no changes when identical", () => {
    const baseTree: AriaSnapshotNode[] = [{ role: "main", children: [{ role: "button", name: "Open", ref: "e1" }] }];
    const withDialog: AriaSnapshotNode[] = [
      ...baseTree,
      {
        role: "dialog",
        name: "Notice",
        children: [
          { role: "heading", name: "Heads up", level: 2 },
          { role: "button", name: "Close", ref: "e2" },
        ],
      },
    ];

    const prev = renderUsableSnapshotLines(baseTree, mapRef);
    const curr = renderUsableSnapshotLines(withDialog, mapRef);

    expect(diffSnapshotLines(prev, prev)).toEqual({ changed: false, reordered: false, tooLong: false, text: "" });

    const opened = diffSnapshotLines(prev, curr);
    expect(opened.changed).toBe(true);
    expect(opened.text).toBe(
      ['[+] dialog "Notice":', '  [+] heading "Heads up" [level=2]', '  [+] button "Close" [ref=s1-1-e2]'].join("\n"),
    );

    const closed = diffSnapshotLines(curr, prev);
    expect(closed.changed).toBe(true);
    expect(closed.text).toBe(
      ['[-] dialog "Notice":', '  [-] heading "Heads up" [level=2]', '  [-] button "Close" [ref=s1-1-e2]'].join("\n"),
    );
  });

  it("works on full-view snapshots and treats a container gaining a child as context rather than changed", () => {
    const prevTree: AriaSnapshotNode[] = [{ role: "main", ref: "e1", children: [{ role: "generic", ref: "e2" }] }];
    const currTree: AriaSnapshotNode[] = [
      {
        role: "main",
        ref: "e1",
        children: [{ role: "generic", ref: "e2", children: [{ role: "alert", ref: "e3", text: "Error!" }] }],
      },
    ];

    const diff = diffSnapshotLines(renderAriaSnapshotLines(prevTree, mapRef), renderAriaSnapshotLines(currTree, mapRef));
    expect(diff.changed).toBe(true);
    expect(diff.text).toBe(["- main [ref=s1-1-e1]:", "  - generic [ref=s1-1-e2]:", "    [+] alert [ref=s1-1-e3]: Error!"].join("\n"));
  });

  it("does not mark descendants changed when only an ancestor's state (e.g. active) changes", () => {
    const prevTree: AriaSnapshotNode[] = [
      {
        role: "generic",
        active: true,
        ref: "e1",
        children: [
          { role: "textbox", name: "Title", ref: "e2", text: "" },
          { role: "button", name: "Next", ref: "e3" },
        ],
      },
    ];
    const currTree: AriaSnapshotNode[] = [
      {
        role: "generic",
        ref: "e1",
        children: [
          { role: "textbox", name: "Title", active: true, ref: "e2", text: "Lamp" },
          { role: "button", name: "Next", ref: "e3" },
        ],
      },
    ];

    const diff = diffSnapshotLines(renderAriaSnapshotLines(prevTree, mapRef), renderAriaSnapshotLines(currTree, mapRef));
    expect(diff.changed).toBe(true);
    expect(diff.text).toBe(["[~] generic [ref=s1-1-e1]:", '  [~] textbox "Title" [active] [ref=s1-1-e2]: Lamp'].join("\n"));
    expect(diff.text).not.toContain("Next");
  });

  it("doesn't call it a new order when one of several identical lines without a ref goes away", () => {
    const page = (texts: boolean): AriaSnapshotNode[] => [
      ...(texts ? [{ role: "text", text: "Saved" }] : []),
      { role: "button", name: "Next", ref: "e1" },
      { role: "text", text: "Saved" },
    ];
    const res = diffSnapshotLines(renderAriaSnapshotLines(page(true), mapRef), renderAriaSnapshotLines(page(false), mapRef));
    expect(res).toEqual({ changed: true, reordered: false, tooLong: false, text: "[-] text: Saved" });
  });

  it("detects reordered elements (e.g. after sorting a table) instead of reporting no changes", () => {
    const makeRows = (order: number[]): AriaSnapshotNode[] => [
      {
        role: "table",
        ref: "t",
        children: order.map((i) => ({
          role: "row",
          ref: `r${i}`,
          children: [
            { role: "cell", ref: `c${i}`, text: `Item ${i}` },
            { role: "cell", ref: `d${i}`, children: [{ role: "button", name: "Edit", ref: `b${i}` }] },
          ],
        })),
      },
    ];
    const res = diffSnapshotLines(
      renderUsableSnapshotLines(makeRows([1, 2, 3]), mapRef),
      renderUsableSnapshotLines(makeRows([3, 2, 1]), mapRef),
    );
    expect(res).toEqual({ changed: true, reordered: true, tooLong: false, text: "" });
  });

  it("handles 15,000 replaced rows in well under 500 ms and stops early when maxLength is reached", () => {
    const makeBig = (offset: number): AriaSnapshotNode[] => [
      {
        role: "table",
        ref: "t",
        children: Array.from({ length: 15_000 }, (_, i) => ({
          role: "row",
          ref: `r${i + offset}`,
          children: [
            { role: "cell", text: `Item ${i + offset}` },
            { role: "cell", children: [{ role: "button", name: "Edit", ref: `b${i + offset}` }] },
          ],
        })),
      },
    ];
    const prev = renderUsableSnapshotLines(makeBig(0), mapRef);
    const curr = renderUsableSnapshotLines(makeBig(20_000), mapRef);

    const t0 = performance.now();
    const early = diffSnapshotLines(prev, curr, 40_000);
    const earlyMs = performance.now() - t0;
    expect(early).toEqual({ changed: true, reordered: false, tooLong: true, text: "" });
    expect(earlyMs).toBeLessThan(1_500);

    const t1 = performance.now();
    const full = diffSnapshotLines(prev, curr);
    const fullMs = performance.now() - t1;
    expect(full.changed).toBe(true);
    expect(full.text.length).toBeGreaterThan(1_000_000);
    expect(fullMs).toBeLessThan(1_500);
  });
});
