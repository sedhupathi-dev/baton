import { useRef, useState } from "react";
import { reportApiError } from "../api.ts";

/**
 * One change at a time, with its error. Not `useMutation`: what's sent here holds passwords and keys, which would stay
 * in its cache after the dialog closed.
 */
export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** Runs `action`; true when it worked. */
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      reportApiError(e);
      setError(e);
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}
