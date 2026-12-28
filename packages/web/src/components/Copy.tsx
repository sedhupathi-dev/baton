import { useState } from "react";
import { Icon } from "./Icon.tsx";

/**
 * Puts text on the clipboard. The clipboard API only exists on secure pages (https, localhost), and baton is often
 * opened over plain http on the LAN, so this falls back to selecting a hidden textarea and copying that.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the old way
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  const fullscreen = document.fullscreenElement;
  try {
    (fullscreen ?? document.querySelector(".live") ?? document.body).append(area);
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/** Saves text as a file through the browser's download. */
export function downloadText(fileName: string, text: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A copy button: an icon alone (`label` is its name), or with the word "Copy" next to it. */
export function CopyButton({ text, label, withWord = false }: { text: string; label: string; withWord?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const word = state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy";
  return (
    <button
      type="button"
      className={withWord ? "btn small ghost" : "icon-btn"}
      aria-label={label}
      title={state === "idle" ? label : word}
      onClick={() => {
        void copyText(text).then((ok) => {
          setState(ok ? "copied" : "failed");
          setTimeout(() => setState("idle"), 1500);
        });
      }}
    >
      <Icon name={state === "copied" ? "check" : "copy"} size={13} />
      {withWord && word}
    </button>
  );
}
