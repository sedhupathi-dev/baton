import { describe, expect, it } from "vitest";
import { mergeScopedSecrets, pickSecret } from "./lookup.ts";

describe("secrets lookup", () => {
  it("picks profile over group over global", () => {
    const g = { name: "pw", scope: "global" as const, id: "1" };
    const grp = { name: "pw", scope: "group" as const, id: "2" };
    const p = { name: "pw", scope: "profile" as const, id: "3" };

    expect(pickSecret([])).toBeUndefined();
    expect(pickSecret([g])).toBe(g);
    expect(pickSecret([g, grp])).toBe(grp);
    expect(pickSecret([grp, g])).toBe(grp);
    expect(pickSecret([g, p, grp])).toBe(p);
  });

  it("merges own and inherited secrets with precedence and alphabetical order", () => {
    const rows = [
      { name: "z-global", scope: "global" as const, scopeName: null },
      { name: "shared", scope: "global" as const, scopeName: null },
      { name: "shared", scope: "group" as const, scopeName: "team" },
      { name: "shared", scope: "profile" as const, scopeName: "acct-a" },
      { name: "from-group", scope: "group" as const, scopeName: "team" },
      { name: "from-group", scope: "global" as const, scopeName: null },
    ];

    expect(mergeScopedSecrets("profile", rows)).toEqual([
      { name: "from-group", scope: "group", scopeName: "team", inherited: true },
      { name: "shared", scope: "profile", scopeName: "acct-a", inherited: false },
      { name: "z-global", scope: "global", scopeName: null, inherited: true },
    ]);

    expect(
      mergeScopedSecrets(
        "group",
        rows.filter((r) => r.scope !== "profile"),
      ),
    ).toEqual([
      { name: "from-group", scope: "group", scopeName: "team", inherited: false },
      { name: "shared", scope: "group", scopeName: "team", inherited: false },
      { name: "z-global", scope: "global", scopeName: null, inherited: true },
    ]);
  });
});
