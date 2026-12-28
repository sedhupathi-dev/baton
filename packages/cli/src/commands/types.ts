import type { CliContext } from "../context.ts";

export type OptionSpec = Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }>;
export type OptionValue = string | boolean | Array<string | boolean> | undefined;
export type Values = Record<string, OptionValue>;

export type Command = {
  /** Words that select it: `["profile", "open"]`. */
  name: string[];
  /** Arguments after the name, for help: `<name> [--over-limit]`. */
  usage: string;
  summary: string;
  options?: OptionSpec;
  /** Required positional arguments; `rest` takes any number after them. */
  args?: string[];
  rest?: boolean;
  /** Least number of `rest` arguments (e.g. 1 for `set <key=value>...`). */
  minRest?: number;
  run: (ctx: CliContext, positionals: string[], values: Values) => Promise<number | undefined>;
};

export const str = (v: string | boolean | Array<string | boolean> | undefined) => (typeof v === "string" ? v : undefined);
export const strs = (v: string | boolean | Array<string | boolean> | undefined): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : undefined;
export const flag = (v: string | boolean | Array<string | boolean> | undefined) => v === true;
