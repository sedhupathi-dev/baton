import { describe, expect, it } from "vitest";
import { checkForbiddenText, checkTarballFiles, isAllowedTarballPath, npmEnv } from "./release-npm.ts";

const VALID_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "COMMERCIAL-LICENSE.md",
  "dist/bin.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/runner.js",
  "dist/watchdog.js",
  "dist/types/sdk/index.d.ts",
  "web/index.html",
  "web/assets/app.js",
];

describe("isAllowedTarballPath", () => {
  it("allows dist/**, web/**, licences, README.md and package.json", () => {
    for (const file of VALID_FILES) {
      expect(isAllowedTarballPath(file)).toEqual({ ok: true });
    }
  });

  it("refuses source maps, tests, env files and unexpected paths", () => {
    expect(isAllowedTarballPath("dist/index.js.map")).toEqual({ ok: false, reason: "source map" });
    expect(isAllowedTarballPath("web/assets/app.js.map")).toEqual({ ok: false, reason: "source map" });
    expect(isAllowedTarballPath("dist/index.test.js")).toEqual({ ok: false, reason: "test file" });
    expect(isAllowedTarballPath("dist/types/sdk/foo.spec.d.ts")).toEqual({ ok: false, reason: "test file" });
    expect(isAllowedTarballPath("dist/testing/harness.js")).toEqual({ ok: false, reason: "test file" });
    expect(isAllowedTarballPath(".env")).toEqual({ ok: false, reason: "env file" });
    expect(isAllowedTarballPath("dist/.env.local")).toEqual({ ok: false, reason: "env file" });
    expect(isAllowedTarballPath("src/index.ts")).toEqual({ ok: false, reason: "not in allowed paths" });
    expect(isAllowedTarballPath("../escape")).toEqual({ ok: false, reason: "invalid path" });
  });
});

describe("checkTarballFiles", () => {
  it("passes when all required files are present and no unexpected files exist", () => {
    expect(checkTarballFiles(VALID_FILES)).toEqual([]);
  });

  it("refuses a tarball with a disallowed file", () => {
    const errors = checkTarballFiles([...VALID_FILES, "dist/bin.js.map", ".env", "docs/notes.md"]);
    expect(errors).toHaveLength(3);
    expect(errors.join("\n")).toContain("dist/bin.js.map");
    expect(errors.join("\n")).toContain(".env");
    expect(errors.join("\n")).toContain("docs/notes.md");
  });

  it("refuses a tarball missing required files", () => {
    const errors = checkTarballFiles(VALID_FILES.filter((f) => f !== "README.md"));
    expect(errors).toEqual(["missing required file in tarball: README.md"]);
  });
});

describe("checkForbiddenText", () => {
  it("passes when no file contains the repo or home folder path", () => {
    const files = [
      { path: "package.json", content: '{"name":"@thirailabs/baton"}' },
      { path: "dist/bin.js", content: "console.log('ready');\n" },
    ];
    expect(checkForbiddenText(files, ["/srv/work/baton", "/home/alice"])).toEqual([]);
  });

  it("fails when a file mentions the build machine's repo or home path", () => {
    const files = [
      { path: "dist/index.js", content: "const root = '/srv/work/baton/packages/server';\n" },
      { path: "web/index.html", content: Buffer.from("<!-- built in /home/alice/src -->") },
    ];
    const errors = checkForbiddenText(files, ["/srv/work/baton/", "/home/alice"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("dist/index.js");
    expect(errors[0]).toContain("/srv/work/baton");
    expect(errors[1]).toContain("web/index.html");
    expect(errors[1]).toContain("/home/alice");
  });
});

describe("npmEnv", () => {
  it("isolates npm cache and userconfig inside tempDir", () => {
    const env = npmEnv("/tmp/baton-test-123", { PATH: "/usr/bin" });
    expect(env.npm_config_cache).toBe("/tmp/baton-test-123/npm-cache");
    expect(env.npm_config_userconfig).toBe("/tmp/baton-test-123/npmrc");
    expect(env.npm_config_audit).toBe("false");
    expect(env.npm_config_fund).toBe("false");
  });
});
