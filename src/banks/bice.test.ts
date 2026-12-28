import { describe, it, expect } from "vitest";
import {
  BICE_CF_CLEAR_TIMEOUT_MS,
  BICE_CF_RELOAD_AFTER_MS,
  BICE_TC_BILLED_PERIODS_MIN,
  BICE_EMPTY_SCRAPE_ERROR,
  billedPeriodsToRead,
  BICE_PERSONAS_LOGIN_URL,
  BICE_TC_ROW_ATTEMPTS,
  BICE_TC_ROW_TIMEOUT_MS,
  BICE_LOGIN_NO_MESSAGE_ERROR,
  biceLoginStallError,
  describeBiceLoginStall,
  describePage,
  isCloudflareChallengeText,
  isCloudflareInterstitial,
  isEmptyBiceScrape,
  isLoginUrl,
  nextCloudflareAction,
  nextTcRowWaitAction,
} from "./bice.js";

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

describe("login stall", () => {
  it("uses the bank's own message when the page shows one", () => {
    expect(biceLoginStallError(["", " Usuario o clave inválidos. "])).toBe(
      "Error de login: Usuario o clave inválidos.",
    );
  });

  it("does not claim invalid credentials when the page shows no message", () => {
    expect(biceLoginStallError([])).toBe(BICE_LOGIN_NO_MESSAGE_ERROR);
    expect(BICE_LOGIN_NO_MESSAGE_ERROR).not.toMatch(/credenciales/i);
  });

  it("describes the stalled form with redacted error text", () => {
    expect(
      describeBiceLoginStall({
        errorTexts: ["RUT 12.345.678-5 bloqueado"],
        turnstile: true,
        turnstileToken: false,
        usernameFilled: true,
        loginFormVisible: true,
      }),
    ).toBe(
      '  Still on the login host: error text "RUT [rut] bloqueado"; login form yes; username filled yes; Turnstile yes, token no',
    );
    expect(
      describeBiceLoginStall({
        errorTexts: [],
        turnstile: false,
        turnstileToken: null,
        usernameFilled: null,
        loginFormVisible: false,
      }),
    ).toBe("  Still on the login host: error text none; login form no; username filled n/a; Turnstile no");
  });
});

describe("nextTcRowWaitAction", () => {
  it("stops when rows are found", () => {
    expect(
      nextTcRowWaitAction({ attempt: 1, maxAttempts: 4, rowsFound: true, skeletonVisible: true }),
    ).toBe("done");
  });

  it("waits once while a skeleton is visible, then reloads a stuck skeleton", () => {
    expect(
      nextTcRowWaitAction({ attempt: 1, maxAttempts: 4, rowsFound: false, skeletonVisible: true }),
    ).toBe("wait-more");
    expect(
      nextTcRowWaitAction({ attempt: 2, maxAttempts: 4, rowsFound: false, skeletonVisible: true }),
    ).toBe("reload");
    expect(
      nextTcRowWaitAction({ attempt: 1, maxAttempts: 4, rowsFound: false, skeletonVisible: false }),
    ).toBe("reload");
  });

  it("gives up once attempts are exhausted", () => {
    expect(
      nextTcRowWaitAction({ attempt: 4, maxAttempts: 4, rowsFound: false, skeletonVisible: true }),
    ).toBe("give-up");
  });

  it("treats the bank empty-state as settled after one poll", () => {
    const settled = { maxAttempts: 4, rowsFound: false, skeletonVisible: false, settledEmpty: true };
    expect(nextTcRowWaitAction({ ...settled, attempt: 0 })).toBe("wait-more");
    expect(nextTcRowWaitAction({ ...settled, attempt: 1 })).toBe("empty");
  });

  it("uses a multi-attempt budget longer than a single flat 20s wait", () => {
    expect(BICE_TC_ROW_ATTEMPTS).toBeGreaterThanOrEqual(3);
    expect(BICE_TC_ROW_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
  });
});

describe("Cloudflare interstitial", () => {
  it("recognizes the challenge title on the homepage and the login host", () => {
    expect(isCloudflareInterstitial("Just a moment...")).toBe(true);
    expect(isCloudflareInterstitial("  Un momento…  ")).toBe(true);
    expect(isCloudflareInterstitial("Checking your browser")).toBe(true);
    expect(isCloudflareInterstitial("Banco BICE")).toBe(false);
    expect(isCloudflareInterstitial("")).toBe(false);
    expect(isCloudflareChallengeText("Banco BICE", "Para continuar, necesitamos verificar que eres una persona.")).toBe(true);
    expect(isCloudflareChallengeText("Banco BICE", "Verify you are human")).toBe(true);
    expect(isCloudflareChallengeText("Banco BICE", "Saldos y movimientos")).toBe(false);
  });

  it("waits, reloads once, then gives up while the challenge title stays", () => {
    expect(nextCloudflareAction({ elapsedMs: 1000, challenged: false, reloaded: false })).toBe("done");
    expect(nextCloudflareAction({ elapsedMs: BICE_CF_RELOAD_AFTER_MS - 1, challenged: true, reloaded: false })).toBe("wait");
    expect(nextCloudflareAction({ elapsedMs: BICE_CF_RELOAD_AFTER_MS, challenged: true, reloaded: false })).toBe("reload");
    expect(nextCloudflareAction({ elapsedMs: BICE_CF_RELOAD_AFTER_MS + 1000, challenged: true, reloaded: true })).toBe("wait");
    expect(nextCloudflareAction({ elapsedMs: BICE_CF_CLEAR_TIMEOUT_MS, challenged: true, reloaded: true })).toBe("give-up");
  });
});

describe("billedPeriodsToRead", () => {
  it("reads recent statements even when BICE_MONTHS is unset", () => {
    expect(billedPeriodsToRead(0)).toBe(BICE_TC_BILLED_PERIODS_MIN);
    expect(billedPeriodsToRead(5)).toBe(5);
    expect(billedPeriodsToRead(20)).toBe(11);
  });
});

describe("isEmptyBiceScrape", () => {
  it("fails closed only when account and TC both yielded nothing", () => {
    expect(isEmptyBiceScrape({ accountMovements: 0, tcMovements: 0 })).toBe(true);
    expect(isEmptyBiceScrape({ accountMovements: 50, tcMovements: 0 })).toBe(false);
    expect(BICE_EMPTY_SCRAPE_ERROR).toMatch(/^Banco BICE: login OK/);
  });
});
