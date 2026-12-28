import { ViewerMessage } from "@baton/shared";
import { describe, expect, it } from "vitest";
import { keyStroke, MAX_KEYED_CHARS, textMessages } from "./typing.ts";

const keysOf = (messages: ViewerMessage[]) => messages.flatMap((m) => (m.type === "key" && m.event === "down" ? [m.key] : []));

describe("typed text to messages", () => {
  it("sends a short line key by key, down and up, in order", () => {
    const sent = textMessages("a1 .");
    expect(sent.map((m) => (m.type === "key" ? `${m.event} ${m.key} ${m.code}` : m.type))).toEqual([
      "down a KeyA",
      "up a KeyA",
      "down 1 Digit1",
      "up 1 Digit1",
      "down   Space",
      "up   Space",
      "down . ",
      "up . ",
    ]);
    for (const m of sent) expect(ViewerMessage.safeParse(m).success).toBe(true);
  });

  it("types a one-time code one key per digit", () => {
    expect(keysOf(textMessages("123456"))).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it.each([
    ["longer text", "x".repeat(MAX_KEYED_CHARS + 1)],
    ["several lines", "one\ntwo"],
    ["other characters", "héllo"],
    ["a tab", "a\tb"],
  ])("sends %s as one paste", (_name, text) => {
    expect(textMessages(text)).toEqual([{ type: "paste", text }]);
  });

  it("still keys a line of the longest length, and sends nothing for no text", () => {
    expect(keysOf(textMessages("x".repeat(MAX_KEYED_CHARS)))).toHaveLength(MAX_KEYED_CHARS);
    expect(textMessages("")).toEqual([]);
  });

  it("presses the special keys without text", () => {
    expect(keyStroke("Backspace")).toEqual([
      { type: "key", event: "down", key: "Backspace", code: "Backspace", modifiers: 0 },
      { type: "key", event: "up", key: "Backspace", code: "Backspace", modifiers: 0 },
    ]);
  });
});
