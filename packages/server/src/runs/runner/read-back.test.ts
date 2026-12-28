import { describe, expect, it } from "vitest";
import { ToolForbiddenError, wholeNameTarget, withoutPageQuotes } from "./read-back.ts";

describe("withoutPageQuotes", () => {
  it("keeps Playwright's own words and drops every quote from the page, also one with several lines", () => {
    const message = [
      "locator.click: Timeout 10000ms exceeded.",
      "Call log:",
      "  - waiting for getByRole('button', { name: 'Save', exact: true })",
      '    - locator resolved to <button title="first line',
      'TopS3cr…">Save</button>',
      "  - attempting click action",
      "    2 × waiting for element to be visible, enabled and stable",
      "      - element is visible, enabled and stable",
      "      - <p>Your password is TopS3…</p> intercepts pointer events",
      "    - retrying click action",
    ].join("\n");
    expect(withoutPageQuotes(new Error(message)).message.split("\n")).toEqual([
      "locator.click: Timeout 10000ms exceeded.",
      "Call log:",
      "  - waiting for getByRole('button', { name: 'Save', exact: true })",
      "  - attempting click action",
      "      - element is visible, enabled and stable",
      "    - another element is in front of it",
      "    - retrying click action",
      "This profile has stored secrets, so names must match in full; a ref from a snapshot always works.",
    ]);
  });

  it("drops the elements a strict mode error lists", () => {
    const message = [
      "locator.click: Error: strict mode violation: getByText('is') resolved to 2 elements:",
      "    1) <p>Your password is TopS3…</p> aka getByText('Your password is TopS3')",
      "    2) <p>This is it</p> aka getByText('This is it')",
    ].join("\n");
    expect(withoutPageQuotes(new Error(message)).message).toBe(message.split("\n")[0]);
  });
});

describe("wholeNameTarget", () => {
  it("refuses selectors, forces whole names, and leaves refs alone", () => {
    expect(() => wholeNameTarget({ selector: "input[value^='a']" })).toThrow(ToolForbiddenError);
    expect(wholeNameTarget({ role: "button", name: "Save", exact: false })).toEqual({ role: "button", name: "Save", exact: true });
    expect(wholeNameTarget({ ref: "abcd-1-e3" })).toEqual({ ref: "abcd-1-e3" });
  });
});
