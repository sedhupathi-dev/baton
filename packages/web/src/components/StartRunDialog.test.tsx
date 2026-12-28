// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { sensitiveTexts, withTexts } from "../sensitive-fields.ts";
import { StartRunDialog } from "./StartRunDialog.tsx";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => async () => {} }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const marked = { type: "string", sensitive: true };
const inputSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    password: marked,
    login: { type: "object", properties: { pin: { anyOf: [marked, { type: "null" }] } } },
    number: { type: "number", sensitive: true },
    list: { type: "array", items: marked },
  },
};

describe("sensitive inputs in the start form", () => {
  it("finds the marked texts and puts what's typed where it belongs", () => {
    expect(sensitiveTexts(inputSchema)).toEqual([["password"], ["login", "pin"]]);
    expect(
      withTexts({ title: "Lamp" }, [
        [["login", "pin"], "1234"],
        [["password"], ""],
      ]),
    ).toEqual({
      title: "Lamp",
      login: { pin: "1234" },
    });
  });

  it("asks in a password field with Show and Hide, and keeps nothing afterwards", async () => {
    const call = vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "automations.list") return [{ name: "upload-listing", info: { inputSchema, pace: "normal" } }] as never;
      if (name === "profiles.list") return [{ name: "acct-a" }] as never;
      return { id: "r_new" } as never;
    });
    const queries = new QueryClient();
    const view = render(
      <QueryClientProvider client={queries}>
        <StartRunDialog onClose={() => {}} />
      </QueryClientProvider>,
    );
    const field = (await screen.findByLabelText("password")) as HTMLInputElement;
    expect([field.type, field.autocomplete]).toEqual(["password", "off"]);
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(field.type).toBe("text");
    fireEvent.click(screen.getByRole("button", { name: "Hide password" }));
    expect(field.type).toBe("password");

    fireEvent.change(field, { target: { value: "made-up-password" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", input: { password: "made-up-password" } },
      }),
    );
    view.unmount();
    await waitFor(() => expect(queries.getMutationCache().getAll()).toEqual([]));
  });
});
