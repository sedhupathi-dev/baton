import { afterEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { testLicenceKeys } from "../testing/licence-keys.ts";
import { LOCAL_ENV } from "./web-auth.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("licence HTTP API", () => {
  it("sets, shows and removes the licence, with the key in no answer or event", async () => {
    const keys = testLicenceKeys();
    h = await apiHarness({ licenceKeys: keys.publicKeys });
    expect(await h.client.call("licence.get")).toMatchObject({ state: "none" });

    const key = keys.licence();
    const answers: unknown[] = [await h.client.call("licence.set", { body: { key } })];
    answers.push(await h.client.call("licence.get"));
    expect(answers[1]).toMatchObject({ state: "valid", licence: { holder: "Example Team", seats: 5 } });

    // Refused and malformed requests don't echo the key either.
    const bodies = [
      JSON.stringify({ key: `${key}x` }),
      JSON.stringify({ key, extra: 1 }),
      JSON.stringify({ key: key.repeat(100) }),
      JSON.stringify({ key: testLicenceKeys().licence() }),
      `{"key":"${key}"`,
    ];
    for (const body of bodies) {
      const res = await h.app.request("/api/licence", { method: "POST", headers: { "content-type": "application/json" }, body }, LOCAL_ENV);
      expect(res.status).toBe(400);
      answers.push(await res.text());
    }

    await h.client.call("licence.delete");
    expect(await h.client.call("licence.get")).toMatchObject({ state: "none" });
    const events = await h.client.call("events.list", {});
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["licence.set", "licence.removed"]));

    for (const part of key.split(".").slice(1)) expect(JSON.stringify([answers, events])).not.toContain(part.slice(0, 20));
  });
});
