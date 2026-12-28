import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localClient } from "@baton/shared/socket";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "../app.ts";
import { homePaths } from "../config/home.ts";
import { KEY_BYTES } from "../secrets/crypto.ts";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { LOCAL_ENV } from "./web-auth.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("secrets HTTP API", () => {
  it("never leaks a secret value in answers, events, or validation errors", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });

    const secretVal = "ULTRA_SECRET_VALUE_DO_NOT_ECHO_42";

    // Valid set, list, sites-only update, and delete never return the value.
    const setRes = await h.client.call("secrets.set", {
      body: { name: "login", profile: "acct-a", value: secretVal, sites: ["https://app.example.com"] },
    });
    expect(JSON.stringify(setRes)).not.toContain(secretVal);

    const listRes = await h.client.call("secrets.list", { query: { profile: "acct-a" } });
    expect(JSON.stringify(listRes)).not.toContain(secretVal);
    expect(listRes).toHaveLength(1);

    const events = await h.client.call("events.list", {});
    expect(JSON.stringify(events)).not.toContain(secretVal);

    // Rejected request bodies carrying the secret value must never echo it in validation errors.
    const invalidBodies: unknown[] = [
      { name: "bad name with spaces", value: secretVal, sites: ["https://app.example.com"] },
      { name: "login", value: secretVal, sites: ["http://app.example.com"] },
      { name: "login", value: secretVal, extraField: "nope" },
      { name: "login", value: secretVal, group: "team", profile: "acct-a" },
      { name: "login", value: secretVal, group: "no-such-group" },
      { name: "login", value: 12345, extra: secretVal },
      { name: "login", value: "x".repeat(70_000) + secretVal },
    ];
    for (const body of invalidBodies) {
      const res = await h.app.request(
        "/api/secrets",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        LOCAL_ENV,
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      const text = await res.text();
      expect(text, `body=${JSON.stringify(body).slice(0, 80)}`).not.toContain(secretVal);
    }

    // Malformed JSON carrying the secret value.
    const malformed = await h.app.request(
      "/api/secrets",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"name":"login","value":"${secretVal}"`,
      },
      LOCAL_ENV,
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain(secretVal);
  });

  it("still starts the server when secret.key is broken, returning a clear error only when secrets are used", async () => {
    const dir = await mkdtemp(join(tmpdir(), "baton-bad-key-srv-"));
    const paths = homePaths(dir);
    const logs: string[] = [];
    await writeFile(paths.secretKey, "not-valid-base64!!!\n", { mode: 0o600 });
    await chmod(paths.secretKey, 0o644); // wrong permissions AND bad content

    const server = await startServer({
      home: dir,
      host: "127.0.0.1",
      port: 0,
      log: (l) => logs.push(l),
      display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
    });
    try {
      const local = localClient(paths.socket);
      // Health and normal routes work fine.
      const health = await local.call("health");
      expect(health.ok).toBe(true);
      // Listing secrets works (no key needed).
      expect(await local.call("secrets.list", {})).toEqual([]);
      // Setting a secret fails with a clear key error (and never logs the secret value).
      const secretVal = "NEVER_LOG_THIS_ON_KEY_ERROR";
      await expect(
        local.call("secrets.set", { body: { name: "pw", value: secretVal, sites: ["https://app.example.com"] } }),
      ).rejects.toThrow(/permissions 0644/i);
      expect(logs.join("\n")).not.toContain(secretVal);
    } finally {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes BATON_SECRET_KEY from process.env on start so real hook and run child processes never see it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "baton-env-scrub-"));
    const paths = homePaths(dir);
    const envKey = randomBytes(KEY_BYTES).toString("base64");
    const prevEnvKey = process.env.BATON_SECRET_KEY;
    process.env.BATON_SECRET_KEY = envKey;

    const server = await startServer({
      home: dir,
      host: "127.0.0.1",
      port: 0,
      display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
    });
    try {
      // Removed from process.env immediately at startup.
      expect(process.env.BATON_SECRET_KEY).toBeUndefined();

      const local = localClient(paths.socket);
      await local.call("groups.create", { body: { name: "team" } });
      await local.call("profiles.create", { body: { name: "acct-a", group: "team" } });

      // Secrets still work using the captured env key (and no key file is written).
      await local.call("secrets.set", {
        body: { name: "login", profile: "acct-a", value: "top-secret", sites: ["https://app.example.com"] },
      });
      expect(existsSync(paths.secretKey)).toBe(false);

      // 1. Real run child process (forked runner/main.ts via automations.add -> describe).
      const runEnvOut = join(dir, "run-child-env.txt");
      const autoFile = join(dir, "check-env.ts");
      const sdkUrl = new URL("../../../sdk/src/index.ts", import.meta.url).href;
      await writeFile(
        autoFile,
        `import { writeFileSync } from "node:fs";
import { defineAutomation } from ${JSON.stringify(sdkUrl)};
writeFileSync(${JSON.stringify(runEnvOut)}, JSON.stringify({ hasKey: "BATON_SECRET_KEY" in process.env, val: process.env.BATON_SECRET_KEY ?? null }));
export default defineAutomation({ name: "check-env", start: "s1", steps: { s1: { run: async () => {} } } });
`,
      );
      await local.call("automations.add", { body: { path: autoFile } });
      const runChildSeen = JSON.parse(await readFile(runEnvOut, "utf8")) as { hasKey: boolean; val: string | null };
      expect(runChildSeen).toEqual({ hasKey: false, val: null });

      // 2. Real hook child process (spawned shell command on run.queued).
      const hookEnvOut = join(dir, "hook-child-env.txt");
      await local.call("hooks.add", {
        body: {
          on: ["run.queued"],
          command: `printf '%s' "\${BATON_SECRET_KEY:-MISSING}" > ${JSON.stringify(hookEnvOut)}`,
        },
      });
      const started = await local.call("runs.start", {
        body: { automation: "check-env", profile: "acct-a", input: {}, notBefore: "2099-01-01T00:00:00.000Z" },
      });
      await expect.poll(async () => readFile(hookEnvOut, "utf8").catch(() => "")).toBe("MISSING");
      await local.call("runs.stop", { params: { id: started.id } });
    } finally {
      await server.stop();
      if (prevEnvKey === undefined) delete process.env.BATON_SECRET_KEY;
      else process.env.BATON_SECRET_KEY = prevEnvKey;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
