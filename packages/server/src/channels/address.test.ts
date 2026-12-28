import { describe, expect, it } from "vitest";
import { webhookParts, webhookUrl } from "./address.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
const TEAMS =
  "https://default0001.0a.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/w1/triggers/manual/paths/invoke?api-version=1&sig=s3cretSignature123";

describe("webhook addresses", () => {
  it("takes Slack's and Teams's own", () => {
    expect(webhookUrl("slack", SLACK).hostname).toBe("hooks.slack.com");
    expect(webhookUrl("slack", SLACK.replace("slack.com", "slack-gov.com")).hostname).toBe("hooks.slack-gov.com");
    expect(webhookUrl("teams", TEAMS).search).toContain("sig=s3cretSignature123");
    expect(webhookUrl("teams", TEAMS.replace(":443", "")).port).toBe("");
  });

  it.each([
    ["not https", SLACK.replace("https:", "http:")],
    ["another scheme", "file:///etc/passwd"],
    ["another host", "https://app.example.com/services/T/B/x"],
    ["the host inside another", "https://hooks.slack.com.example.com/services/T/B/x"],
    ["a longer name", "https://evilhooks.slack.com/services/T/B/x"],
    ["a user", "https://user@hooks.slack.com/services/T/B/x"],
    ["an empty user", "https://@hooks.slack.com/services/T/B/x"],
    ["the host as a password", "https://hooks.slack.com:x@app.example.com/services/T/B/x"],
    ["a port", "https://hooks.slack.com:8443/services/T/B/x"],
    ["a trailing dot", "https://hooks.slack.com./services/T/B/x"],
    ["a backslash", "https://hooks.slack.com\\@app.example.com/services/T/B/x"],
    ["a line break", "https://hooks.slack.com/services/T/B\n/x"],
    ["a space", " https://hooks.slack.com/services/T/B/x"],
    ["one slash", "https:/hooks.slack.com/services/T/B/x"],
    ["letters that only look right", "https://hooks.ｓlack.com/services/T/B/x"],
    ["an encoded host", "https://hooks%2eslack.com/services/T/B/x"],
    ["another path", "https://hooks.slack.com/triggers/T/B/x"],
    ["a path that climbs out", "https://hooks.slack.com/services/../api/x"],
    ["no path", "https://hooks.slack.com/services/"],
    ["a fragment", `${SLACK}#x`],
  ])("refuses a Slack address with %s, without repeating it", (_what, address) => {
    expect(() => webhookUrl("slack", address)).toThrow(/Slack incoming webhook/);
    try {
      webhookUrl("slack", address);
    } catch (e) {
      expect((e as Error).message).not.toContain("/T/B");
    }
  });

  it.each([
    ["Slack's", SLACK],
    ["the suffix alone", "https://environment.api.powerplatform.com/x"],
    ["an empty label", "https://.environment.api.powerplatform.com/x"],
    ["the suffix in the middle", "https://a.environment.api.powerplatform.com.example.com/x"],
    ["no dot before the suffix", "https://evilenvironment.api.powerplatform.com/x"],
    ["no path", "https://a.environment.api.powerplatform.com"],
  ])("refuses a Teams address: %s", (_what, address) => {
    expect(() => webhookUrl("teams", address)).toThrow(/Workflows app/);
  });

  it.each([
    "https://prod-01.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=oldSecretSignature",
    "https://tenant.webhook.office.com/webhookb2/abc/IncomingWebhook/def/ghi",
    "https://outlook.office.com/webhook/abc/IncomingWebhook/def/ghi",
  ])("says that an old Teams address no longer works", (address) => {
    let message = "";
    try {
      webhookUrl("teams", address);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/no longer works.*Workflows app/);
    expect(message).not.toContain("abc");
    expect(message).not.toContain("Signature");
  });

  it("knows which parts to mask on their own", () => {
    expect(webhookParts(SLACK)).toEqual(
      expect.arrayContaining([SLACK, "/services/T000/B000/abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwx"]),
    );
    expect(webhookParts(TEAMS)).toEqual(expect.arrayContaining(["s3cretSignature123", "api-version=1&sig=s3cretSignature123"]));
    expect(webhookParts(TEAMS)).not.toContain("invoke");
  });

  it("finds the key behind a trailing slash, and a signature as written", () => {
    expect(webhookParts(`${SLACK}/`)).toContain("abcdefghijklmnopqrstuvwx");
    const teams = "https://env.01.environment.api.powerplatform.com/invoke?api-version=1&sig=s3cret%2FSig+nature123";
    expect(webhookParts(teams)).toEqual(expect.arrayContaining(["s3cret%2FSig+nature123", "s3cret/Sig nature123"]));
  });
});
