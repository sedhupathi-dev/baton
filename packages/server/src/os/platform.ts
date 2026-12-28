import type { DisplayInfo } from "@baton/shared";
import { type Display, linuxDisplay, linuxDisplayInfo } from "../browser/display.ts";
import { type ProcessControl, procProcesses } from "../browser/processes.ts";
import type { HomePaths } from "../config/home.ts";
import { posixShell, type Shell } from "../hooks/shell.ts";
import { type MachineLoadSource, procMachineLoad } from "../machine/source.ts";
import { type ProcessTable, procTable } from "./process-table.ts";

/** Everything the server needs from the operating system, chosen in one place. */
export type Platform = {
  table: ProcessTable;
  processes: (profilesDir: string) => ProcessControl;
  display: () => Display;
  displayInfo: () => DisplayInfo;
  machine: () => MachineLoadSource;
  shell: Shell;
  /** Where the CLI reaches the server on this machine. */
  localAddress: (paths: HomePaths) => string;
};

export const linuxPlatform: Platform = {
  table: procTable,
  processes: (profilesDir) => procProcesses(profilesDir, procTable),
  display: () => linuxDisplay(),
  displayInfo: () => linuxDisplayInfo(),
  machine: () => procMachineLoad(),
  shell: posixShell,
  localAddress: (paths) => paths.socket,
};
