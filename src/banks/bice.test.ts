import { describe, it, expect } from "vitest";
import { isLoginUrl } from "./bice.js";

describe("isLoginUrl", () => {
  it("recognizes the current and the previous login hosts", () => {
    expect(isLoginUrl("https://login.bice.cl/?src_interaction=abc&client_id=xyz")).toBe(true);
    expect(isLoginUrl("https://auth.bice.cl/realms/personas/protocol/openid-connect/auth")).toBe(true);
  });

  it("does not match the portal, the homepage or lookalike hosts", () => {
    expect(isLoginUrl("https://portalpersonas.bice.cl/home")).toBe(false);
    expect(isLoginUrl("https://banco.bice.cl/personas")).toBe(false);
    expect(isLoginUrl("https://login.bice.cl.evil.com/")).toBe(false);
    expect(isLoginUrl("https://evil.com/?next=login.bice.cl")).toBe(false);
    expect(isLoginUrl("about:blank")).toBe(false);
  });
});
