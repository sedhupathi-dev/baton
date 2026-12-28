// @vitest-environment jsdom
import { ScopedOverrides } from "@baton/shared";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsEditor } from "./SettingsEditor.tsx";

configure({ reactStrictMode: true });
afterEach(cleanup);

const OLD = "http://proxy.example.com:8080";
const NEW = "http://other.example.com:8080";

function editProxy({ passwordStored }: { passwordStored: boolean }) {
  const onSet = vi.fn(async () => {});
  render(
    <SettingsEditor
      schema={ScopedOverrides}
      rows={[
        { key: "proxy", value: OLD, setHere: true },
        { key: "proxySecret", value: passwordStored ? "proxy-login" : null, setHere: passwordStored },
      ]}
      onSet={onSet}
      onUnset={async () => {}}
    />,
  );
  const input = screen.getByRole("textbox", { name: "Proxy" });
  fireEvent.change(input, { target: { value: NEW } });
  return { onSet, submit: () => fireEvent.submit(input.closest("form") as HTMLFormElement) };
}

describe("a new proxy address while a password is stored", () => {
  it("is sent with the password's secret when that's chosen", async () => {
    const { onSet } = editProxy({ passwordStored: true });
    fireEvent.click(screen.getByRole("button", { name: "Save, send the password there" }));
    await waitFor(() => expect(onSet).toHaveBeenCalledWith({ proxy: NEW, proxySecret: "proxy-login" }));
  });

  it("removes the password's secret when that's chosen", async () => {
    const { onSet } = editProxy({ passwordStored: true });
    fireEvent.click(screen.getByRole("button", { name: "Save without password" }));
    await waitFor(() => expect(onSet).toHaveBeenCalledWith({ proxy: NEW }, ["proxySecret"]));
  });

  it("isn't saved by Enter alone", () => {
    const { onSet, submit } = editProxy({ passwordStored: true });
    submit();
    expect(onSet).not.toHaveBeenCalled();
  });

  it("is saved as usual without a stored password", async () => {
    const { onSet } = editProxy({ passwordStored: false });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSet).toHaveBeenCalledWith({ proxy: NEW }));
  });
});
