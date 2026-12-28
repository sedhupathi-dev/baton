/** Checks of the Nix package and module that need no Nix. The real ones: `pnpm release:test` and the module's VM test. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const read = (file: string) => readFile(join(ROOT, file), "utf8");

describe("the Nix package", () => {
  it("has a dependency hash made for this pnpm-lock.yaml", async () => {
    const noted = /# pnpm-lock\.yaml: ([0-9a-f]{64})\n/.exec(await read("nix/package.nix"))?.[1];
    const actual = createHash("sha256")
      .update(await read("pnpm-lock.yaml"))
      .digest("hex");
    expect(
      noted,
      'pnpm-lock.yaml changed: get the new `hash` for nix/package.nix (set it to "", build, copy it from the error), then update the sha256 in the comment above it',
    ).toBe(actual);
  });
});

describe("the NixOS module", () => {
  it("gives the service sh and baton, for command hooks", async () => {
    const path = /\n {6}path = \[([^\]]*)\];/.exec(await read("nix/module.nix"))?.[1]?.split(/\s+/);
    expect(path).toEqual(expect.arrayContaining(["pkgs.bash", "cfg.package"]));
  });
});
