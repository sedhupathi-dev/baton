/** Run by vitest before every test file, unit and end-to-end. */
import { afterAll, afterEach } from "vitest";
import { assertStayedHere, guardOutside } from "./outside-guard.ts";

guardOutside();
afterEach(assertStayedHere);
afterAll(assertStayedHere);
