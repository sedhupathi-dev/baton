import { describe, expect, it } from "vitest";
import { sessionEnded } from "./sessions.ts";

const DAY = 24 * 60 * 60 * 1000;
const at = (day: number) => new Date(Date.UTC(2026, 0, 1) + day * DAY).toISOString();

describe("sessionEnded", () => {
  it.each`
    created | used    | since   | now    | idle  | max    | outside  | ended
    ${0}    | ${null} | ${null} | ${29}  | ${30} | ${90}  | ${false} | ${false}
    ${0}    | ${null} | ${null} | ${30}  | ${30} | ${90}  | ${false} | ${true}
    ${0}    | ${60}   | ${null} | ${89}  | ${30} | ${90}  | ${false} | ${false}
    ${0}    | ${89}   | ${null} | ${90}  | ${30} | ${90}  | ${false} | ${true}
    ${0}    | ${0}    | ${null} | ${7}   | ${30} | ${90}  | ${true}  | ${true}
    ${0}    | ${0}    | ${null} | ${7}   | ${30} | ${90}  | ${false} | ${false}
    ${0}    | ${29}   | ${null} | ${30}  | ${30} | ${90}  | ${true}  | ${true}
    ${0}    | ${29}   | ${null} | ${29}  | ${60} | ${365} | ${true}  | ${false}
    ${0}    | ${0}    | ${null} | ${2}   | ${1}  | ${90}  | ${true}  | ${true}
    ${0}    | ${4}    | ${null} | ${5}   | ${30} | ${5}   | ${true}  | ${true}
    ${0}    | ${0}    | ${400}  | ${429} | ${30} | ${90}  | ${false} | ${false}
    ${0}    | ${0}    | ${400}  | ${430} | ${30} | ${90}  | ${false} | ${true}
  `(
    "created day $created, used $used, counting from $since, on day $now (idle $idle, max $max, outside $outside): $ended",
    ({ created, used, since, now, idle, max, outside, ended }) => {
      const session = {
        createdAt: at(created),
        lastUsedAt: used === null ? null : at(used),
        sessionSince: since === null ? null : at(since),
      };
      expect(sessionEnded(session, { idleDays: idle, maxDays: max }, { outside, now: new Date(at(now)) })).toBe(ended);
    },
  );
});
