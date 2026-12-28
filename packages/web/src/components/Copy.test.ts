// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./Copy.tsx";

describe("copyText", () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("puts the fallback textarea inside the live element in full screen", async () => {
    const live = document.createElement("div");
    live.className = "live";
    document.body.append(live);
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: live });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => {
        expect(live.querySelector("textarea")?.value).toBe("selected text");
        return true;
      }),
    });

    await expect(copyText("selected text")).resolves.toBe(true);
    expect(live.querySelector("textarea")).toBeNull();
  });
});
