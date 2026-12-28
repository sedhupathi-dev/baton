import { useEffect, useState } from "react";
import { ago, exactTime } from "../format.ts";
import { Tooltip } from "./Tooltip.tsx";

/** The current time, updated every `everyMs` (pass `null` to stay static), so "5m ago" keeps up on a page that has stopped refreshing. */
export function useNow(everyMs: number | null = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (everyMs === null) return;
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** A moment shown as "5m ago" (or "yesterday 23:10"), with the exact date and time in a tooltip. */
export function When({ at }: { at: string | null }) {
  const now = useNow();
  if (!at) return <span>—</span>;
  return <Tooltip label={ago(at, now)}>{exactTime(at)}</Tooltip>;
}
