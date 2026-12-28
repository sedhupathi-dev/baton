import type { ViewerMessage } from "@baton/shared";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { keyStroke, textMessages } from "./typing.ts";

/**
 * The bar text is typed in on a touch screen. The field is left to the browser (not React state), so what was typed
 * is nowhere but in it, and it is emptied on sending, closing and when the bar goes away.
 */
export function TypingBar({
  send,
  input,
  onDone,
}: {
  send: (m: ViewerMessage) => void;
  input: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  onDone: () => void;
}) {
  const [hidden, setHidden] = useState(false);
  // Several lines were pasted: a one-line field would run them together.
  const [lines, setLines] = useState(false);
  const composing = useRef(false);
  const clear = () => {
    if (input.current) input.current.value = "";
  };
  const oneLine = () => {
    clear();
    if (!lines) return;
    flushSync(() => setLines(false));
    input.current?.focus();
  };
  const submit = () => {
    for (const m of textMessages(input.current?.value ?? "")) send(m);
    oneLine();
  };
  const press = (key: string) => {
    for (const m of keyStroke(key)) send(m);
  };

  useLayoutEffect(
    () => () => {
      if (input.current) input.current.value = "";
    },
    [input],
  );
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden" && input.current) input.current.value = "";
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, [input]);

  // Buttons must not take the focus from the field, or the keyboard closes.
  const keep = (e: React.SyntheticEvent) => e.preventDefault();
  const props = {
    name: "baton-live-input",
    "aria-label": "Text to type into the page",
    placeholder: "Type or paste for the page",
    autoCorrect: "off",
    autoCapitalize: "none",
    spellCheck: false,
    enterKeyHint: "send" as const,
    maxLength: 100_000,
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (composing.current || e.nativeEvent.isComposing) return;
      const empty = e.currentTarget.value === "";
      if (e.key === "Enter") {
        e.preventDefault();
        if (empty) press("Enter");
        else submit();
      } else if (e.key === "Backspace" && empty) {
        e.preventDefault();
        press("Backspace");
      }
    },
  };

  return (
    <div className="typing-bar">
      <div className="typing-keys">
        <button type="button" className="btn" aria-label="Backspace on page" onPointerDown={keep} onClick={() => press("Backspace")}>
          ⌫
        </button>
        <button type="button" className="btn" aria-label="Tab key" onPointerDown={keep} onClick={() => press("Tab")}>
          Tab
        </button>
        <button type="button" className="btn" aria-label="Enter key" onPointerDown={keep} onClick={() => press("Enter")}>
          ↵
        </button>
        <button
          type="button"
          className="btn"
          aria-label="Hide typed text"
          aria-pressed={hidden}
          onPointerDown={keep}
          onClick={() => setHidden((h) => !h)}
        >
          Hide
        </button>
      </div>
      <div className="typing-field">
        {lines ? (
          <textarea
            ref={input as RefObject<HTMLTextAreaElement>}
            rows={1}
            autoComplete="off"
            className={hidden ? "masked" : undefined}
            {...props}
          />
        ) : (
          <input
            ref={input as RefObject<HTMLInputElement>}
            type={hidden ? "password" : "text"}
            autoComplete={hidden ? "off" : "one-time-code"}
            {...props}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text/plain");
              if (!/[\r\n]/.test(text)) return;
              e.preventDefault();
              const field = e.currentTarget;
              const whole =
                field.value.slice(0, field.selectionStart ?? undefined) +
                text +
                field.value.slice(field.selectionEnd ?? field.value.length);
              field.value = "";
              flushSync(() => setLines(true));
              if (input.current) input.current.value = whole.slice(0, 100_000);
              input.current?.focus();
            }}
          />
        )}
        <button type="button" className="btn primary" aria-label="Send text to page" onPointerDown={keep} onClick={submit}>
          Send
        </button>
      </div>
      <button
        type="button"
        className="btn typing-done"
        aria-label="Close keyboard"
        onPointerDown={keep}
        onClick={() => {
          clear();
          input.current?.blur();
          onDone();
        }}
      >
        Done
      </button>
    </div>
  );
}
