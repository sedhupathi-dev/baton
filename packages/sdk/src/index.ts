// What automation files import.

export { BATON_VERSION, type Pace } from "@baton/shared";
export type { BrowserContext, Locator, Page } from "playwright-core";
export {
  type Action,
  type ActionContext,
  AUTOMATION,
  type Automation,
  type AutomationDefinition,
  type AutomationRef,
  defineAutomation,
  type HandoverOptions,
  type InputOf,
  isAutomation,
  isRest,
  type NetworkOptions,
  type Next,
  type Once,
  type Rest,
  type ResultOf,
  type RunLog,
  type Screen,
  type SolvedCheck,
  type Step,
  type StepContext,
  type StepOptions,
  type StepRun,
  sensitive,
} from "./automation.ts";
export {
  type Client,
  type ClientOptions,
  createClient,
  type FinishedRun,
  localClient,
  type StartedRun,
  startRun,
  waitForRun,
} from "./client.ts";
export { between, type Duration, hours, minutes, ms, randomInt, seconds } from "./duration.ts";
