// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

describe("a takeover link's secret", () => {
  it("leaves the address at once, also for a second link pasted later, and is nowhere else", async () => {
    window.history.replaceState(null, "", "/link#first-secret");
    const { linkSecret, onLinkSecret } = await import("./linkSecret.ts");
    expect(linkSecret()).toBe("first-secret");
    expect(window.location.href).not.toContain("secret");
    const heard = vi.fn();
    const stop = onLinkSecret(heard);
    window.location.hash = "second-secret";
    await expect.poll(() => linkSecret()).toBe("second-secret");
    expect(window.location.hash).toBe("");
    expect(heard).toHaveBeenCalled();
    stop();
    expect(JSON.stringify([window.localStorage, window.sessionStorage])).not.toContain("secret");
  });
});
