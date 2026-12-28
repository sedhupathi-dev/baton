import type { OverLimit } from "@baton/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys, overLimitOf } from "../api.ts";
import { OverLimitDialog } from "./OverLimitDialog.tsx";

/**
 * Opening a profile's browser from the web UI: asks first when the limit is reached, then shows the live view.
 * Returns the action and the dialog to render.
 */
export function useOpenBrowser() {
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [asking, setAsking] = useState<{ profile: string; details: OverLimit } | null>(null);
  const open = useMutation({
    mutationFn: ({ profile, overLimit }: { profile: string; overLimit: boolean }) =>
      api.call("browser.open", { params: { name: profile }, body: { overLimit } }),
    onSuccess: async (result, { profile }) => {
      setAsking(null);
      await queries.invalidateQueries({ queryKey: keys.profiles });
      await queries.invalidateQueries({ queryKey: keys.status });
      await navigate({ to: "/profiles/$name/live", params: { name: profile }, search: { hold: result.holderId } });
    },
    onError: (e, { profile }) => {
      const details = overLimitOf(e);
      if (details) setAsking({ profile, details });
    },
  });
  const dialog = asking ? (
    <OverLimitDialog
      profile={asking.profile}
      details={asking.details}
      busy={open.isPending}
      onCancel={() => setAsking(null)}
      onOpenAnyway={() => open.mutate({ profile: asking.profile, overLimit: true })}
    />
  ) : null;
  const error = open.error && !overLimitOf(open.error) ? open.error : null;
  return { open: (profile: string) => open.mutate({ profile, overLimit: false }), pending: open.isPending, dialog, error };
}
