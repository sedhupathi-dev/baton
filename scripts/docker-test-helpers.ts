/**
 * Pure helpers for `scripts/docker-test.ts`: container runtime detection, `/proc` sandbox verification for Chromium,
 * and host network address selection.
 */
import type { NetworkInterfaceInfo } from "node:os";

export type ContainerRuntime = {
  /** Container CLI (`docker` or `podman`). */
  engine: "docker" | "podman";
  /** Compose executable and leading args (`["docker", "compose"]` or `["podman-compose"]`). */
  compose: [string, ...string[]];
};

export type CommandProbe = (cmd: string, args: string[]) => boolean;

/**
 * Picks an available container engine + compose tool. Prefers Docker with `docker compose`, then Podman with
 * `podman-compose`. Throws a descriptive error listing what is missing when neither pair is usable.
 */
export function detectContainerRuntime(probe: CommandProbe): ContainerRuntime {
  const hasDocker = probe("docker", ["--version"]);
  if (hasDocker && probe("docker", ["compose", "version"])) {
    return { engine: "docker", compose: ["docker", "compose"] };
  }
  const hasPodman = probe("podman", ["--version"]);
  if (hasPodman && probe("podman-compose", ["--version"])) {
    return { engine: "podman", compose: ["podman-compose"] };
  }
  if (hasDocker) {
    throw new Error(
      "found `docker`, but `docker compose` is not available; install the Docker Compose plugin (or podman + podman-compose)",
    );
  }
  if (hasPodman) {
    throw new Error("found `podman`, but `podman-compose` is not available; install `podman-compose` (or docker + docker compose)");
  }
  throw new Error("no container runtime found: install `docker` (with `docker compose`) or `podman` (with `podman-compose`)");
}

export type ProcEntry = {
  pid: number;
  cmdline: string;
  /** Raw `/proc/<pid>/status` text. */
  status: string;
};

export type SandboxCheckResult = {
  ok: true;
  rendererCount: number;
  sandboxedRenderers: number;
  pid1SeccompFilters: number;
  minRendererSeccompFilters: number;
};

/** Extracts the tab/space-separated fields of a single `/proc/<pid>/status` key (e.g. `Seccomp`, `NSpid`, `Uid`). */
export function parseProcStatusField(status: string, field: string): string[] | null {
  const prefix = `${field}:`;
  for (const rawLine of status.split(/\r?\n/)) {
    if (!rawLine.startsWith(prefix)) continue;
    const rest = rawLine.slice(prefix.length).trim();
    return rest ? rest.split(/\s+/) : [];
  }
  return null;
}

function parseNonNegativeInt(value: string | undefined, label: string): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`could not parse ${label} (got: ${value ?? "missing"})`);
  }
  return Number(value);
}

/**
 * Verifies from `/proc` entries inside the container (not from flags alone) that Chromium is running as a normal
 * user with its own sandbox active:
 * - at least one Chromium renderer process exists;
 * - no Chromium process runs with `--no-sandbox` or as uid 0;
 * - every renderer process has `Seccomp: 2`, strictly more `Seccomp_filters` than PID 1 (proving Chromium installed
 *   its own seccomp-bpf filter on top of the container's), AND a nested PID namespace (`NSpid` has >= 2 PIDs).
 */
export function checkChromeSandbox(entries: readonly ProcEntry[]): SandboxCheckResult {
  const pid1 = entries.find((e) => e.pid === 1);
  if (!pid1) {
    throw new Error("could not find PID 1 in /proc");
  }
  const pid1SeccompFilters = parseNonNegativeInt(parseProcStatusField(pid1.status, "Seccomp_filters")?.[0], "PID 1 Seccomp_filters");

  const chrome = entries.filter((e) => /(?:^|\/)(?:chromium|chrome)(?:\s|$)/.test(e.cmdline));
  if (chrome.length === 0) {
    throw new Error("no Chromium processes found in /proc");
  }
  for (const proc of chrome) {
    if (/(?:^|\s)--no-sandbox(?:\s|$)/.test(proc.cmdline)) {
      throw new Error(`Chromium pid ${proc.pid} was launched with --no-sandbox`);
    }
    const uids = parseProcStatusField(proc.status, "Uid");
    if (!uids || uids.length === 0) {
      throw new Error(`could not read Uid for Chromium pid ${proc.pid}`);
    }
    if (uids.some((u) => Number(u) === 0)) {
      throw new Error(`Chromium pid ${proc.pid} is running as root (Uid: ${uids.join(" ")})`);
    }
  }

  const renderers = chrome.filter((e) => /(?:^|\s)--type=renderer(?:\s|$)/.test(e.cmdline));
  if (renderers.length === 0) {
    throw new Error("no Chromium renderer processes found in /proc");
  }

  let sandboxedRenderers = 0;
  let minRendererSeccompFilters = Number.POSITIVE_INFINITY;
  for (const proc of renderers) {
    const seccomp = parseProcStatusField(proc.status, "Seccomp");
    const filters = parseNonNegativeInt(
      parseProcStatusField(proc.status, "Seccomp_filters")?.[0],
      `Chromium renderer pid ${proc.pid} Seccomp_filters`,
    );
    const nspid = parseProcStatusField(proc.status, "NSpid");
    const seccompMode = seccomp?.[0];
    if (seccompMode !== "2") {
      throw new Error(`Chromium renderer pid ${proc.pid} does not have seccomp BPF enabled (Seccomp: ${seccompMode ?? "missing"})`);
    }
    if (filters <= pid1SeccompFilters) {
      throw new Error(
        `Chromium renderer pid ${proc.pid} did not add its own seccomp filter (renderer Seccomp_filters=${filters}, PID 1=${pid1SeccompFilters})`,
      );
    }
    if (!nspid || nspid.length < 2) {
      throw new Error(`Chromium renderer pid ${proc.pid} is not in a child PID namespace (NSpid: ${nspid?.join(" ") ?? "missing"})`);
    }
    if (filters < minRendererSeccompFilters) minRendererSeccompFilters = filters;
    sandboxedRenderers++;
  }

  return { ok: true, rendererCount: renderers.length, sandboxedRenderers, pid1SeccompFilters, minRendererSeccompFilters };
}

/**
 * Returns non-loopback IPv4 and non-link-local IPv6 addresses on the host, deduplicated. Used to verify that a
 * loopback-published port is not reachable on any other host interface, and to pick an address the container can
 * reach for the test fixture site.
 */
export function nonLoopbackAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): { ipv4: string[]; ipv6: string[] } {
  const ipv4 = new Set<string>();
  const ipv6 = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.internal) continue;
      if (info.family === "IPv4") {
        ipv4.add(info.address);
      } else if (info.family === "IPv6" && !info.address.toLowerCase().startsWith("fe80:")) {
        ipv6.add(info.address);
      }
    }
  }
  return { ipv4: [...ipv4], ipv6: [...ipv6] };
}
