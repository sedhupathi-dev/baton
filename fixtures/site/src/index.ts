import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import type { ScenarioInput } from "./scenario.ts";
import { Store } from "./store.ts";

export { Scenario, type ScenarioInput } from "./scenario.ts";
export { CATEGORIES, type Listing, USER } from "./store.ts";

export type FixtureSite = {
  url: string;
  /** Merges scenario switches (validated) and returns the full scenario. */
  scenario: (input: ScenarioInput) => ReturnType<Store["setScenario"]>;
  state: () => ReturnType<Store["snapshot"]>;
  reset: () => void;
  stop: () => Promise<void>;
};

/** Starts the test site on 127.0.0.1 (a free port unless one is given). Each call has its own state. */
export function startFixtureSite({ port = 0, scenario }: { port?: number; scenario?: ScenarioInput } = {}): Promise<FixtureSite> {
  const store = new Store();
  if (scenario) store.setScenario(scenario);
  const app = createApp(store);
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info: AddressInfo) => {
      resolve({
        url: `http://127.0.0.1:${info.port}`,
        scenario: (input) => store.setScenario(input),
        state: () => store.snapshot(),
        reset: () => store.reset(),
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
