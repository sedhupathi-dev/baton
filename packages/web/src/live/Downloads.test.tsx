// @vitest-environment jsdom

import type { LiveDownload } from "@baton/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DownloadsPanel } from "./Downloads.tsx";

afterEach(cleanup);

const inProgress: LiveDownload = {
  id: "one",
  filename: "upload-listing.csv",
  receivedBytes: 40,
  totalBytes: 100,
  state: "in_progress",
  startedAt: "2026-12-26T00:00:00.000Z",
};

describe("DownloadsPanel", () => {
  it("shows unknown progress and completed saves only for viewers in control", () => {
    const items: LiveDownload[] = [
      inProgress,
      { ...inProgress, id: "two", filename: "other.bin", receivedBytes: 12, totalBytes: null, startedAt: "2026-12-26T00:01:00.000Z" },
      {
        ...inProgress,
        id: "three",
        filename: "done.txt",
        receivedBytes: 20,
        totalBytes: 20,
        state: "completed",
        startedAt: "2026-12-26T00:02:00.000Z",
      },
    ];
    const { rerender } = render(<DownloadsPanel open items={items} watching={false} profile="acct-a" onClose={() => {}} />);
    expect(screen.getByText("upload-listing.csv")).toBeTruthy();
    expect(screen.getByText("40 B of 100 B · 40%")).toBeTruthy();
    expect(screen.getByText("12 B · Downloading…")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Save done.txt/ })).toHaveLength(1);

    rerender(<DownloadsPanel open items={items} watching profile="acct-a" onClose={() => {}} />);
    expect(screen.queryByRole("link", { name: /Save done.txt/ })).toBeNull();
  });
});
