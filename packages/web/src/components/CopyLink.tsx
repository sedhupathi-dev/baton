import type { LinkCreated } from "@baton/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.ts";
import { time } from "../format.ts";
import { copyText } from "./Copy.tsx";
import { ErrorBox } from "./ErrorBox.tsx";

/** Makes a takeover link for a waiting run and copies it. Its address is shown once, here. */
export function CopyLink({ runId }: { runId: string }) {
  const [made, setMade] = useState<{ link: LinkCreated; copied: boolean } | null>(null);
  const make = useMutation({
    mutationFn: () => api.call("runs.link", { params: { id: runId } }),
    onSuccess: async (link) => setMade({ link, copied: await copyText(link.url) }),
    // The address isn't kept in the query cache.
    gcTime: 0,
  });
  const copy = async () => {
    if (made) setMade({ link: made.link, copied: await copyText(made.link.url) });
  };
  return (
    <>
      <button type="button" className="btn ghost" disabled={make.isPending} onClick={() => make.mutate()}>
        {make.isPending ? "Making a link…" : "Copy link"}
      </button>
      {made && (
        <div className="link-made" role="status">
          <span className="small">
            <b>{made.copied ? "Link copied." : "Copy this link."}</b>{" "}
            <span className="muted">It works once, until {time(made.link.expiresAt)}. Anyone who has it may be able to use it.</span>
          </span>
          <div className="link-made-row">
            <input readOnly aria-label="Takeover link" value={made.link.url} onFocus={(e) => e.target.select()} />
            <button type="button" className="btn small" onClick={() => void copy()}>
              Copy
            </button>
          </div>
        </div>
      )}
      <ErrorBox error={make.error} />
    </>
  );
}
