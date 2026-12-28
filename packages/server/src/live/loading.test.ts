import { describe, expect, it } from "vitest";
import { AT_REST, addressOf, arrived, settled, started } from "./loading.ts";

describe("page loading state", () => {
  it("reports a destination without changing the address of the page still shown", () => {
    const loading = started(AT_REST, { url: "https://app.example.com/next", navigationType: "differentDocument" });
    expect(loading).toEqual({ loading: true, goingTo: "https://app.example.com/next", failed: false });
  });

  it("ignores moves within the current page", () => {
    const loading = started(AT_REST, { url: "https://app.example.com/#section", navigationType: "sameDocument" });
    expect(loading).toBe(AT_REST);
  });

  it("clears the destination when the page arrives and remembers browser error pages", () => {
    const loading = started(AT_REST, { url: "https://down.example.com/", navigationType: "differentDocument" });
    expect(arrived(loading, { unreachableUrl: "https://down.example.com/" })).toEqual({
      loading: true,
      goingTo: null,
      failed: true,
    });
  });

  it("clears pending addresses when a load stops or does not commit", () => {
    const loading = started(AT_REST, { url: "https://app.example.com/slow", navigationType: "differentDocument" });
    expect(settled(loading)).toEqual(AT_REST);
  });

  it("uses the unreachable address for an error page and keeps URL fragments", () => {
    expect(addressOf({ url: "chrome-error://chromewebdata/", unreachableUrl: "https://down.example.com/" })).toBe(
      "https://down.example.com/",
    );
    expect(addressOf({ url: "https://app.example.com/page", urlFragment: "#part" })).toBe("https://app.example.com/page#part");
  });
});
