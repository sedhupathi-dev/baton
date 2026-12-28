import { expect, it } from "vitest";
import { keyedLock } from "./lock.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("runs operations on one key one after another, also after a failed one, and others meanwhile", async () => {
  const lock = keyedLock();
  const log: string[] = [];
  const step =
    (name: string, ms: number, fail = false) =>
    async () => {
      log.push(`${name} starts`);
      await wait(ms);
      log.push(`${name} ends`);
      if (fail) throw new Error(name);
      return name;
    };
  const results = await Promise.allSettled([lock("a", step("a1", 20, true)), lock("a", step("a2", 0)), lock("b", step("b1", 0))]);
  expect(results.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual(["failed", "a2", "b1"]);
  expect(log).toEqual(["a1 starts", "b1 starts", "b1 ends", "a1 ends", "a2 starts", "a2 ends"]);
});
