import { describe, expect, it } from "vitest";
import {
  describeLoginResponse,
  isLoggableLoginResponse,
  redactLoginText,
  summarizeLoginBody,
  urlHostPath,
} from "./login-network.js";

describe("summarizeLoginBody", () => {
  it("keeps error fields and reduces every other JSON value to its type", () => {
    const body = JSON.stringify({
      code: "AUTH_INVALID_CREDENTIALS",
      message: "RUT 12.345.678-5 o clave incorrecta",
      access_token: "eyJhbGciOiJIUzI1NiJ9.secret",
      user: { rut: "123456785", name: "Juan", attemptsLeft: 2 },
      accounts: [{ number: "00-123-45678-09", balance: 1234567 }],
    });
    const out = summarizeLoginBody("application/json; charset=utf-8", body);
    expect(out).toContain('code: "AUTH_INVALID_CREDENTIALS"');
    expect(out).toContain('message: "RUT [rut] o clave incorrecta"');
    expect(out).toContain("access_token: <string>");
    expect(out).toContain("user: {rut: <string>, name: <string>, attemptsLeft: <number>}");
    expect(out).toContain("accounts: [{number: <string>, balance: <number>}]");
    for (const leaked of ["eyJhbGci", "123456785", "12.345.678", "Juan", "45678", "1234567"]) {
      expect(out).not.toContain(leaked);
    }
  });

  it("reads a Keycloak error out of an HTML response", () => {
    const html = `<html><head><title>Ingreso Personas</title></head><body>
      <form id="kc-form-login"><input id="username" value="123456785"></form>
      <span id="input-error" class="pf-m-error kc-feedback-text">Usuario o clave inválidos.</span></body></html>`;
    const out = summarizeLoginBody("text/html;charset=utf-8", html);
    expect(out).toMatch(/^<html, \d+ chars> title "Ingreso Personas" error "Usuario o clave inválidos\."$/);
    expect(out).not.toContain("123456785");
  });

  it("says so when an HTML response has no error element", () => {
    expect(summarizeLoginBody("text/html", "<html><title>Just a moment...</title></html>")).toMatch(
      /title "Just a moment\.\.\." no error element$/,
    );
  });

  it("never echoes an unknown body", () => {
    expect(summarizeLoginBody("text/plain", "rut=123456785&pass=hunter2")).toBe("<text/plain, 26 chars>");
    expect(summarizeLoginBody("application/json", "{not json")).toBe("<unparseable JSON, 9 chars>");
    expect(summarizeLoginBody("application/json", "  ")).toBe("(empty body)");
  });
});

describe("describeLoginResponse", () => {
  it("logs method, host + path, status and redirect without queries", () => {
    expect(
      describeLoginResponse({
        method: "POST",
        url: "https://login.bice.cl/realms/personas/login-actions/authenticate?session_code=SC&execution=EX",
        status: 302,
        contentType: "",
        location: "https://portalpersonas.bice.cl/inicio?code=abc&state=xyz",
        body: null,
      }),
    ).toBe(
      "  [NET] POST login.bice.cl/realms/personas/login-actions/authenticate → 302 → portalpersonas.bice.cl/inicio",
    );
    expect(
      describeLoginResponse({
        method: "POST",
        url: "https://bff.bancofalabella.cl/v1/login?x=1",
        status: 200,
        contentType: "application/json",
        body: '{"errorCode":"UNKNOWN_ERROR","data":null}',
      }),
    ).toBe('  [NET] POST bff.bancofalabella.cl/v1/login → 200 · {errorCode: "UNKNOWN_ERROR", data: <null>}');
    expect(
      describeLoginResponse({ method: "GET", url: "https://x.cl/a", status: 500, contentType: "", body: null }),
    ).toBe("  [NET] GET x.cl/a → 500 · (body unavailable)");
  });
});

describe("helpers", () => {
  it("skips preflight and static assets", () => {
    expect(isLoggableLoginResponse({ method: "OPTIONS", resourceType: "fetch" })).toBe(false);
    expect(isLoggableLoginResponse({ method: "GET", resourceType: "image" })).toBe(false);
    expect(isLoggableLoginResponse({ method: "POST", resourceType: "xhr" })).toBe(true);
    expect(isLoggableLoginResponse({ method: "POST", resourceType: "document" })).toBe(true);
  });

  it("redacts RUTs, amounts, emails and long numbers but keeps years and small counts", () => {
    expect(redactLoginText("RUT 12345678-5, a@b.cl, $ 1.234, 2026, 3 intentos, 998877")).toBe(
      "RUT [rut], [email], [amount], 2026, 3 intentos, [n]",
    );
    expect(urlHostPath("not a url?token=1")).toBe("not a url");
  });
});
