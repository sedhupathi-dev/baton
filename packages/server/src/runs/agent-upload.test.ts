import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApiError } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentPageCommand, resolveAgentUploadFiles, validateAgentUploadDir } from "./agent-upload.ts";

let root: string;
let home: string;
let uploadDir: string;
let outsideDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "baton-upload-test-"));
  home = join(root, "home");
  uploadDir = join(root, "agent-uploads");
  outsideDir = join(root, "outside");
  await mkdir(home, { recursive: true });
  await mkdir(uploadDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("validateAgentUploadDir", () => {
  it("accepts a sibling directory and refuses relative paths, BATON_HOME, inside it, above it, and symlinks to them", async () => {
    expect(await validateAgentUploadDir(uploadDir, home)).toBe(await realpath(uploadDir));

    await expect(validateAgentUploadDir("relative/dir", home)).rejects.toThrow(/absolute/);
    await expect(validateAgentUploadDir(home, home)).rejects.toThrow(/BATON_HOME/);
    await expect(validateAgentUploadDir(join(home, "uploads"), home)).rejects.toThrow(/BATON_HOME/);
    // A name that only starts with two dots is still inside.
    await expect(validateAgentUploadDir(join(home, "..hidden"), home)).rejects.toThrow(/BATON_HOME/);
    await expect(validateAgentUploadDir(root, home)).rejects.toThrow(/BATON_HOME/);
    await expect(validateAgentUploadDir(dirname(root), home)).rejects.toThrow(/BATON_HOME/);
    await expect(validateAgentUploadDir("/", home)).rejects.toThrow(/BATON_HOME/);

    const linkToHome = join(root, "link-home");
    await symlink(home, linkToHome);
    await expect(validateAgentUploadDir(linkToHome, home)).rejects.toThrow(/BATON_HOME/);

    const linkToParent = join(root, "link-parent");
    await symlink(root, linkToParent);
    await expect(validateAgentUploadDir(linkToParent, home)).rejects.toThrow(/BATON_HOME/);
  });
});

describe("resolveAgentUploadFiles and resolveAgentPageCommand", () => {
  it("refuses uploads when agentUploadDir is not configured", async () => {
    const file = join(uploadDir, "a.txt");
    await writeFile(file, "hello");
    await expect(resolveAgentUploadFiles([file], null, home)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("allows files inside agentUploadDir (and symlinks whose target stays inside) and returns real paths", async () => {
    const sub = join(uploadDir, "sub");
    await mkdir(sub);
    const file = join(sub, "doc.txt");
    await writeFile(file, "ok");
    const internalLink = join(uploadDir, "alias.txt");
    await symlink(file, internalLink);

    const realFile = await realpath(file);
    expect(await resolveAgentUploadFiles([file], uploadDir, home)).toEqual([realFile]);
    expect(await resolveAgentUploadFiles(["sub/doc.txt"], uploadDir, home)).toEqual([realFile]);
    expect(await resolveAgentUploadFiles([internalLink], uploadDir, home)).toEqual([realFile]);
  });

  it("blocks .. traversal, symlinks escaping agentUploadDir, directories, and missing files", async () => {
    const secret = join(outsideDir, "secret.txt");
    await writeFile(secret, "secret");
    const escapeLink = join(uploadDir, "escape.txt");
    await symlink(secret, escapeLink);
    const subDir = join(uploadDir, "nested");
    await mkdir(subDir);

    for (const bad of [
      secret,
      join(uploadDir, "..", "outside", "secret.txt"),
      "../outside/secret.txt",
      escapeLink,
      subDir,
      join(uploadDir, "missing.txt"),
    ]) {
      const err = await resolveAgentUploadFiles([bad], uploadDir, home).catch((e: unknown) => e);
      expect(err, bad).toBeInstanceOf(ApiError);
      expect((err as ApiError).code, bad).toBe("forbidden");
    }
  });

  it("rewrites upload paths inside a batch and fails the whole batch if any upload is outside", async () => {
    const okFile = join(uploadDir, "good.txt");
    const badFile = join(outsideDir, "bad.txt");
    await writeFile(okFile, "good");
    await writeFile(badFile, "bad");
    const link = join(uploadDir, "good-link.txt");
    await symlink(okFile, link);

    const rewritten = await resolveAgentPageCommand(
      {
        kind: "batch",
        commands: [{ kind: "snapshot" }, { kind: "upload", target: { selector: "input" }, files: [link] }],
      },
      uploadDir,
      home,
    );
    expect(rewritten).toEqual({
      kind: "batch",
      commands: [{ kind: "snapshot" }, { kind: "upload", target: { selector: "input" }, files: [await realpath(okFile)] }],
    });

    await expect(
      resolveAgentPageCommand(
        {
          kind: "batch",
          commands: [
            { kind: "snapshot" },
            { kind: "upload", target: { selector: "input" }, files: [okFile] },
            { kind: "upload", target: { selector: "input" }, files: [badFile] },
          ],
        },
        uploadDir,
        home,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
