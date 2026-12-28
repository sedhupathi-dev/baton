import type { MachineLoad } from "@baton/shared";
import { sampleMachine } from "./proc.ts";

/** Current machine load, or null when it can't be read (e.g. not Linux). */
export type MachineLoadSource = () => Promise<MachineLoad | null>;

export function procMachineLoad(sampleMs = 1000): MachineLoadSource {
  return async () => {
    try {
      return await sampleMachine({ sampleMs });
    } catch {
      return null;
    }
  };
}
