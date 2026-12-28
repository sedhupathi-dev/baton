import { describe, expect, it } from "vitest";
import { showAddress } from "./address.ts";

describe("showAddress", () => {
  it("drops https:// and splits the site from the rest", () => {
    expect(showAddress("https://app.example.com/listings/new?x=1#top")).toEqual({
      kind: "secure",
      host: "app.example.com",
      rest: "/listings/new?x=1#top",
    });
  });
  it("shows nothing after the site for its home page", () => {
    expect(showAddress("https://app.example.com/")).toEqual({ kind: "secure", host: "app.example.com", rest: "" });
  });
  it("marks plain http as not secure and keeps the port", () => {
    expect(showAddress("http://127.0.0.1:4600/login")).toEqual({ kind: "insecure", host: "127.0.0.1:4600", rest: "/login" });
  });
  it("shows other addresses as they are", () => {
    expect(showAddress("about:blank")).toEqual({ kind: "other", host: "", rest: "about:blank" });
    expect(showAddress("")).toEqual({ kind: "other", host: "", rest: "" });
  });
});
