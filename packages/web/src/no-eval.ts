/**
 * Zod tries `new Function` to speed up its checks. The Content-Security-Policy refuses that, and browsers report it
 * even though zod copes. Imported first, so it is set before any schema is built.
 */
import { z } from "zod";

z.config({ jitless: true });
