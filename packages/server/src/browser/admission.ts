export type AdmissionRequest = { kind: "manual"; overLimit: boolean } | { kind: "run" };
export type Admission = { ok: true; overLimit: boolean } | { ok: false; open: number; max: number };

/**
 * The browser limit. A run only starts below it. A person may go over it, but only after being asked: with a
 * limit of 2 and 3 open, nothing new starts until the count is back below 2.
 */
export function admit(request: AdmissionRequest, open: number, max: number): Admission {
  if (open < max) return { ok: true, overLimit: false };
  if (request.kind === "manual" && request.overLimit) return { ok: true, overLimit: true };
  return { ok: false, open, max };
}
