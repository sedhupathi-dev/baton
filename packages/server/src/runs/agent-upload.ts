import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ApiError, type BatchItemCommand, type PageCommand } from "@baton/shared";

/** True when `child` is the same path as `parent` or sits inside `parent`. */
function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolves a path to its real canonical path, following symlinks. If the leaf doesn't exist yet,
 * resolves the nearest existing ancestor with `realpath` and appends the remaining segments.
 */
async function resolveRealOrNearest(target: string): Promise<string> {
  const abs = resolve(target);
  try {
    return await realpath(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const realParent = await resolveRealOrNearest(parent);
    const tail = relative(parent, abs);
    return join(realParent, tail);
  }
}

/**
 * Checks that `dir` is a valid `agentUploadDir` setting: absolute, and not `BATON_HOME`,
 * inside `BATON_HOME`, or a folder above `BATON_HOME`. Returns the resolved canonical path.
 */
export async function validateAgentUploadDir(dir: string, batonHome: string): Promise<string> {
  if (!isAbsolute(dir)) {
    throw new ApiError("invalid", "agentUploadDir must be an absolute path");
  }
  const realHome = await resolveRealOrNearest(batonHome);
  const realDir = await resolveRealOrNearest(dir);
  if (isSameOrInside(realDir, realHome) || isSameOrInside(realHome, realDir)) {
    throw new ApiError("invalid", "agentUploadDir cannot be BATON_HOME, inside it, or a folder above it");
  }
  return realDir;
}

/** Resolves and validates upload file paths for an agent token against `agentUploadDir` using `realpath`. */
export async function resolveAgentUploadFiles(
  files: readonly string[],
  agentUploadDir: string | null,
  batonHome: string,
): Promise<string[]> {
  if (!agentUploadDir) {
    throw new ApiError("forbidden", "Agent tokens cannot upload files until agentUploadDir is set in settings.");
  }
  if (!isAbsolute(agentUploadDir)) {
    throw new ApiError("forbidden", "Agent uploads are unavailable because agentUploadDir is not a valid absolute path.");
  }
  let realDir: string;
  try {
    realDir = await realpath(agentUploadDir);
    const info = await stat(realDir);
    if (!info.isDirectory()) {
      throw new ApiError("forbidden", "Agent uploads are unavailable because agentUploadDir is not a directory.");
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("forbidden", "Agent uploads are unavailable because agentUploadDir does not exist.");
  }
  const realHome = await resolveRealOrNearest(batonHome);
  if (isSameOrInside(realDir, realHome) || isSameOrInside(realHome, realDir)) {
    throw new ApiError("forbidden", "Agent uploads are unavailable because agentUploadDir overlaps BATON_HOME.");
  }

  const resolved: string[] = [];
  for (const file of files) {
    const candidate = isAbsolute(file) ? file : resolve(realDir, file);
    let realFile: string;
    try {
      realFile = await realpath(candidate);
    } catch {
      throw new ApiError("forbidden", "Agent tokens can only upload existing files inside agentUploadDir.");
    }
    if (!isSameOrInside(realFile, realDir) || realFile === realDir) {
      throw new ApiError("forbidden", "Agent tokens can only upload files inside agentUploadDir.");
    }
    let fileInfo: Awaited<ReturnType<typeof stat>>;
    try {
      fileInfo = await stat(realFile);
    } catch {
      throw new ApiError("forbidden", "Agent tokens can only upload existing files inside agentUploadDir.");
    }
    if (!fileInfo.isFile()) {
      throw new ApiError("forbidden", "Agent tokens can only upload regular files inside agentUploadDir.");
    }
    resolved.push(realFile);
  }
  return resolved;
}

/**
 * Validates and rewrites all `upload` paths in a page command (or every command in a `batch`)
 * to their resolved real paths before any command runs.
 */
export async function resolveAgentPageCommand(
  command: PageCommand,
  agentUploadDir: string | null,
  batonHome: string,
): Promise<PageCommand> {
  if (command.kind === "upload") {
    return { ...command, files: await resolveAgentUploadFiles(command.files, agentUploadDir, batonHome) };
  }
  if (command.kind === "batch") {
    const commands: BatchItemCommand[] = [];
    for (const item of command.commands) {
      if (item.kind === "upload") {
        commands.push({ ...item, files: await resolveAgentUploadFiles(item.files, agentUploadDir, batonHome) });
      } else {
        commands.push(item);
      }
    }
    return { ...command, commands };
  }
  return command;
}
