import { z } from "zod";

export const ERROR_STATUS = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  over_limit: 409,
  /** The request body is bigger than the route takes. */
  too_large: 413,
  /** Too many tries to sign in: wait, then try again (`details.retryAfterSec`). */
  too_many: 429,
  /** A page command couldn't be done (no such element, a timeout, an error in eval). */
  page_failed: 422,
  internal: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;
export type ErrorStatus = (typeof ERROR_STATUS)[ErrorCode];

export const ApiErrorBody = z.strictObject({
  error: z.enum(Object.keys(ERROR_STATUS) as [ErrorCode, ...ErrorCode[]]),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/** An error the API answered with. `details` is typed per code where it matters (see OverLimit). */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: ErrorStatus;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = details;
  }
}
