import { describe, expect, it } from "vitest";
import { controlOf, type TabOwner, type ViewerIdentity } from "./control.ts";

const me: ViewerIdentity = { id: "v1", name: "web · Chrome on Linux", claims: new Set(["cl_me"]) };
const other: ViewerIdentity = { id: "v2", name: "web · Firefox", claims: new Set() };
const waiting = (holder: TabOwner["holder"]): TabOwner => ({ run: "r_1", status: "needs_takeover", holder });

describe("who controls a tab", () => {
  it("is the script while the run runs", () => {
    expect(controlOf({ run: "r_1", status: "running", holder: null }, me, null)).toEqual({
      you: false,
      by: { kind: "script", name: null },
      run: "r_1",
    });
  });
  it("is whoever holds a waiting run, by claim", () => {
    expect(controlOf(waiting({ claimId: "cl_me", name: "me", via: "web" }), me, null).you).toBe(true);
    expect(controlOf(waiting({ claimId: "cl_x", name: "my-agent", via: "cli" }), me, null)).toEqual({
      you: false,
      by: { kind: "agent", name: "my-agent" },
      run: "r_1",
    });
    expect(controlOf(waiting(null), me, null)).toMatchObject({ you: false, by: { kind: "nobody" } });
  });
  it("is one viewer at a time on tabs no run owns", () => {
    expect(controlOf(null, me, null).you).toBe(true);
    expect(controlOf(null, me, me).you).toBe(true);
    expect(controlOf(null, other, me)).toEqual({ you: false, by: { kind: "person", name: "web · Chrome on Linux" }, run: null });
  });
});
