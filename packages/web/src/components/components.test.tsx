// @vitest-environment jsdom
import { GlobalOverrides, ScopedOverrides } from "@baton/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverLimitDialog } from "./OverLimitDialog.tsx";
import { SettingsEditor } from "./SettingsEditor.tsx";
import { Tooltip } from "./Tooltip.tsx";

afterEach(cleanup);

describe("OverLimitDialog", () => {
  const details = {
    open: 2,
    max: 2,
    browsers: ["acct-a", "acct-b"],
    machine: { cpus: 4, load1: 1.2, load5: 1, load15: 0.8, cpuPercent: 34, memoryTotalMb: 8000, memoryAvailableMb: 3000 },
  };
  it("shows what's open and the machine's load, and asks", () => {
    const onOpenAnyway = vi.fn();
    const onCancel = vi.fn();
    render(<OverLimitDialog profile="acct-c" details={details} busy={false} onOpenAnyway={onOpenAnyway} onCancel={onCancel} />);
    const dialog = screen.getByRole("dialog", { name: "All 2 browsers are in use" });
    expect(dialog.textContent).toContain("acct-a, acct-b are open. Opening acct-c makes it 3 of 2.");
    expect(dialog.textContent).toContain("34%");
    expect(dialog.textContent).toContain("63%");
    expect(dialog.textContent).toContain("load, 4 threads · 15 min: 0.8");
    fireEvent.click(screen.getByRole("button", { name: "Open anyway" }));
    fireEvent.click(screen.getByRole("button", { name: "Wait" }));
    expect(onOpenAnyway).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledOnce();
  });
  it("says so when the load can't be read", () => {
    render(
      <OverLimitDialog profile="x" details={{ ...details, machine: null }} busy={false} onOpenAnyway={() => {}} onCancel={() => {}} />,
    );
    expect(screen.getByText(/load can't be read/)).toBeTruthy();
  });
});

describe("SettingsEditor", () => {
  const rows = [
    { key: "idleCloseMin", value: 15, source: "default" as const, setHere: false },
    { key: "windowSize", value: "1366,768", source: "profile" as const, setHere: true },
  ];

  it("checks a value with the schema before sending it", async () => {
    const onSet = vi.fn(async () => {});
    render(<SettingsEditor rows={rows} schema={ScopedOverrides} onSet={onSet} onUnset={async () => {}} />);
    const input = screen.getByLabelText("Idle browser timeout");
    fireEvent.change(input, { target: { value: "-5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onSet).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(onSet).toHaveBeenCalledWith({ idleCloseMin: 20 }));
  });
  it("offers reset only for values set at this level", () => {
    const onUnset = vi.fn(async () => {});
    render(<SettingsEditor rows={rows} schema={ScopedOverrides} onSet={async () => {}} onUnset={onUnset} />);
    const resets = screen.getAllByRole("button", { name: "Reset" });
    expect(resets).toHaveLength(1);
    fireEvent.click(resets[0] as HTMLElement);
    expect(onUnset).toHaveBeenCalledWith("windowSize");
  });
  it("saves enum and boolean settings directly on click", async () => {
    const onSet = vi.fn(async () => {});
    render(
      <SettingsEditor
        grouped
        rows={[
          { key: "runsPerProfile", value: "one-per-site", source: "default", setHere: false },
          { key: "remoteApi", value: false, source: "default", setHere: false },
        ]}
        schema={GlobalOverrides}
        onSet={onSet}
        onUnset={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "One at a time" }));
    await vi.waitFor(() => expect(onSet).toHaveBeenCalledWith({ runsPerProfile: "one-at-a-time" }));

    fireEvent.click(screen.getByRole("switch", { name: "Remote API" }));
    await vi.waitFor(() => expect(onSet).toHaveBeenCalledWith({ remoteApi: true }));
  });

  it("saves an empty agent upload folder as null and keeps the draft with the server's refusal below the field", async () => {
    const onSet = vi.fn(async (_values: unknown) => {});
    render(
      <SettingsEditor
        rows={[{ key: "agentUploadDir", value: "/srv/agent-uploads", source: "default", setHere: false }]}
        schema={GlobalOverrides}
        onSet={onSet}
        onUnset={async () => {}}
      />,
    );
    const input = screen.getByLabelText("Agents' upload folder") as HTMLInputElement;
    expect(input.placeholder).toBe("Disabled (no uploads)");
    expect(screen.getByText("Absolute folder path agents may upload files from. Leave blank to block agent uploads.")).toBeTruthy();

    onSet.mockRejectedValueOnce(new Error("the folder must be an absolute path"));
    fireEvent.change(input, { target: { value: "relative/path" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toBe("the folder must be an absolute path");
    const row = document.querySelector('[data-setting="agentUploadDir"]') as HTMLElement;
    expect(row.querySelector(".setting-error")?.textContent).toBe("the folder must be an absolute path");
    expect(input.value).toBe("relative/path");

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(onSet).toHaveBeenLastCalledWith({ agentUploadDir: null }));
  });
});

describe("Tooltip", () => {
  const tip = () => screen.getByRole("tooltip", { hidden: true });
  const setup = () => {
    render(
      <>
        <Tooltip label="started 5m ago">Fri, 27 Nov 2026, 07:02:14</Tooltip>
        <button type="button">elsewhere</button>
      </>,
    );
    return screen.getByRole("button", { name: "started 5m ago" });
  };
  it("opens on hover and stays while the pointer is over it, so its text can be selected", () => {
    vi.useFakeTimers();
    try {
      const trigger = setup();
      expect(tip().hidden).toBe(true);
      const root = trigger.parentElement as HTMLElement;
      fireEvent.pointerEnter(root);
      expect(tip().hidden).toBe(false);
      expect(tip().textContent).toBe("Fri, 27 Nov 2026, 07:02:14");
      expect(trigger.getAttribute("aria-describedby")).toBe(tip().id);
      fireEvent.pointerLeave(root);
      fireEvent.pointerEnter(root); // into the tip, which sits inside the same element
      act(() => vi.advanceTimersByTime(500));
      expect(tip().hidden).toBe(false);
      fireEvent.pointerLeave(root);
      act(() => vi.advanceTimersByTime(500));
      expect(tip().hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("opens on focus and closes with Esc", () => {
    const trigger = setup();
    fireEvent.focus(trigger);
    expect(tip().hidden).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(tip().hidden).toBe(true);
  });
  it("a click pins it until a click elsewhere", () => {
    const trigger = setup();
    fireEvent.click(trigger);
    expect(tip().hidden).toBe(false);
    fireEvent.pointerDown(tip());
    expect(tip().hidden).toBe(false);
    fireEvent.pointerDown(screen.getByRole("button", { name: "elsewhere" }));
    expect(tip().hidden).toBe(true);
  });
});
