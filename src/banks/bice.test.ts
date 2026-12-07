import { describe, it, expect } from "vitest";
import { BICE_PERSONAS_LOGIN_URL, describePage, isLoginUrl } from "./bice.js";

describe("BICE_PERSONAS_LOGIN_URL", () => {
  it("is the ingreso entry point, not the login host itself", () => {
    expect(new URL(BICE_PERSONAS_LOGIN_URL).hostname).toBe("ingreso.bice.cl");
    expect(isLoginUrl(BICE_PERSONAS_LOGIN_URL)).toBe(false);
  });
});

describe("describePage", () => {
  it("drops the query string and keeps host, path and a short title", () => {
    expect(describePage("https://login.bice.cl/?src_interaction=abc&client_id=xyz", " Banco  BICE ")).toBe(
      'login.bice.cl/ "Banco BICE"',
    );
  });

  it("truncates long titles and tolerates non-URLs", () => {
    expect(describePage("about:blank", "x".repeat(200))).toBe(`about:blank "${"x".repeat(80)}"`);
    expect(describePage("not a url", "")).toBe('not a url ""');
  });
});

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
