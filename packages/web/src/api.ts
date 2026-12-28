import { ApiError, type Client, createClient, OverLimit, type SecretScope, WEB_REQUEST_HEADER } from "@baton/shared";
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";

/** The typed API client for the web UI: same origin, signed in by cookie, marked as the web UI's requests. */
export const api: Client = createClient({ url: window.location.origin, headers: { [WEB_REQUEST_HEADER]: "1" } });

/** Called for every failed query or change (the router uses it to send signed-out devices to the sign-in page). */
let onApiError: (error: unknown) => void = () => {};
export const setApiErrorHandler = (handler: (error: unknown) => void) => {
  onApiError = handler;
};

/** For calls made outside react-query (passwords and keys stay out of its caches): the same handling of errors. */
export const reportApiError = (error: unknown) => onApiError(error);

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (e) => onApiError(e) }),
  mutationCache: new MutationCache({ onError: (e) => onApiError(e) }),
  defaultOptions: {
    queries: {
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

/** Readable text for any error the UI shows. */
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The over-limit details of an error, if that's what it is. */
export function overLimitOf(e: unknown): OverLimit | null {
  if (!(e instanceof ApiError) || e.code !== "over_limit") return null;
  const parsed = OverLimit.safeParse(e.details);
  return parsed.success ? parsed.data : null;
}

/** Query keys in one place, so changes refresh the right lists. */
export const keys = {
  status: ["status"] as const,
  session: ["session"] as const,
  users: ["users"] as const,
  licence: ["licence"] as const,
  disk: ["disk"] as const,
  groups: ["groups"] as const,
  group: (name: string) => ["groups", name] as const,
  profiles: ["profiles"] as const,
  profile: (name: string) => ["profiles", name] as const,
  browsers: ["browsers"] as const,
  settings: ["settings"] as const,
  /** Every scope's list: a change in one shows up as inherited in others. */
  allSecrets: ["secrets"] as const,
  secrets: (scope: SecretScope, name?: string) => ["secrets", scope, name ?? null] as const,
  tokens: ["tokens"] as const,
  events: ["events"] as const,
  trash: ["trash"] as const,
  links: ["links"] as const,
  channels: ["channels"] as const,
  automations: ["automations"] as const,
  automationStats: (days: number) => ["stats", "automations", days] as const,
  hooks: ["hooks"] as const,
  runs: ["runs"] as const,
  run: (id: string) => ["runs", id] as const,
};
