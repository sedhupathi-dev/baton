import { randomUUID } from "node:crypto";
import { seededRandom } from "./rng.ts";
import { defaultScenario, type Scenario, type ScenarioInput, Scenario as ScenarioSchema } from "./scenario.ts";

export const CATEGORIES = ["Home > Decor", "Home > Kitchen", "Garden > Tools", "Toys > Puzzles"] as const;
export const USER = { name: "demo", password: "demo123", otp: "123456" } as const;

export type Listing = { id: string; title: string; price: number; category: string; photo: string; createdAt: string };
export type Draft = { title: string; price: number; category: string };
type Session = { user: string; expiresAt: number | null; draft?: Draft };

/** Everything the site remembers, in memory. One store per running site, so parallel tests don't share state. */
export class Store {
  scenario: Scenario = defaultScenario();
  listings: Listing[] = [];
  popupsShown = 0;
  /** Page requests whose connection was dropped. */
  dropped = 0;
  private sessions = new Map<string, Session>();
  private otpPending = new Map<string, string>();
  private random = seededRandom(this.scenario.seed);

  /** Merges a partial scenario into the current one (validated) and reseeds when `seed` is given. */
  setScenario(input: ScenarioInput) {
    this.scenario = ScenarioSchema.parse({ ...this.scenario, ...input });
    if (input.offlineForMs !== undefined) this.offlineUntil = Date.now() + this.scenario.offlineForMs;
    if (input.seed !== undefined) this.random = seededRandom(this.scenario.seed);
    return this.scenario;
  }

  reset() {
    this.scenario = defaultScenario();
    this.listings = [];
    this.popupsShown = 0;
    this.dropped = 0;
    this.offlineUntil = 0;
    this.sessions.clear();
    this.otpPending.clear();
    this.random = seededRandom(this.scenario.seed);
  }

  /** True with the given probability, from the seeded sequence. */
  chance(p: number) {
    return p > 0 && this.random() < p;
  }

  startSession(user: string, now = Date.now()) {
    const id = randomUUID();
    const ttl = this.scenario.sessionTtlMs;
    this.sessions.set(id, { user, expiresAt: ttl === null ? null : now + ttl });
    return id;
  }

  /** The live session for this id: undefined when missing; "expired" when its time ran out. */
  session(id: string | undefined, now = Date.now()): Session | "expired" | undefined {
    const s = id ? this.sessions.get(id) : undefined;
    if (!s || !id) return undefined;
    if (s.expiresAt !== null && now >= s.expiresAt) {
      this.sessions.delete(id);
      return "expired";
    }
    return s;
  }

  endSession(id: string | undefined) {
    if (id) this.sessions.delete(id);
  }

  startOtp(user: string) {
    const id = randomUUID();
    this.otpPending.set(id, user);
    return id;
  }

  finishOtp(id: string | undefined, code: string) {
    const user = id ? this.otpPending.get(id) : undefined;
    if (!user || code !== USER.otp || !id) return undefined;
    this.otpPending.delete(id);
    return user;
  }

  addListing(draft: Draft, photo: string, now = new Date()): Listing {
    const listing = { id: String(this.listings.length + 1), ...draft, photo, createdAt: now.toISOString() };
    this.listings.push(listing);
    return listing;
  }

  /** What tests assert on. */
  /** Until when page requests lose their connection (from `offlineForMs`). */
  private offlineUntil = 0;

  /** Whether this page request loses its connection. */
  takeDrop(): boolean {
    if (Date.now() >= this.offlineUntil) return false;
    this.dropped++;
    return true;
  }

  snapshot() {
    return {
      scenario: this.scenario,
      listings: this.listings,
      popupsShown: this.popupsShown,
      sessions: this.sessions.size,
      dropped: this.dropped,
    };
  }
}
