import { describe, expect, it } from "vitest";
import { newRunId } from "./ids.ts";

const ids = (...list: string[]) => {
  let i = 0;
  return () => list[i++] ?? "ffffffff-ffff-4fff-bfff-ffffffffffff";
};

describe("newRunId", () => {
  it("is r_ and the first 10 hex characters of the UUID", async () => {
    expect(await newRunId(ids("3f9a0c12-be45-4d1e-9a7b-0c1d2e3f4a5b"), async () => false)).toBe("r_3f9a0c12be");
  });

  it("picks another id when the first is in use, so an existing run is never replaced", async () => {
    const used = new Set(["r_aaaaaaaaaa"]);
    const id = await newRunId(ids("aaaaaaaa-aa11-4111-8111-111111111111", "bbbbbbbb-bb22-4222-8222-222222222222"), async (x) =>
      used.has(x),
    );
    expect(id).toBe("r_bbbbbbbbbb");
  });

  it("gives up after a few tries instead of looping", async () => {
    await expect(newRunId(ids(), async () => true, 3)).rejects.toThrow(/no unused run id after 3 tries/);
  });
});
