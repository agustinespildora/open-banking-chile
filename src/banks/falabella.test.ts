import { describe, expect, it } from "vitest";
import {
  excludeLoanCalculator,
  falabellaDrawerConfigsReady,
  falabellaLoginBounceAction,
  falabellaLoginBounced,
  falabellaLoginMayRetry,
  falabellaLoginIncomplete,
  FALABELLA_LOGIN_BOUNCE_ATTEMPTS,
  FALABELLA_LOGIN_CONFIGS_ERROR,
  FALABELLA_LOGIN_REJECTED_ERROR,
  emptyFalabellaLoginCallSignal,
  noteFalabellaLoginConsole,
  noteFalabellaLoginResponse,
  FALABELLA_LOGIN_INCOMPLETE_ERROR,
  FALABELLA_LOGIN_SELECTORS,
  falabellaLoginErrorCode,
  fiberHasFalabellaLoginConfig,
  formOwnerHasFalabellaLoginConfig,
  formatFalabellaLoginRut,
  isFalabellaLoginCall,
  isFalabellaLoginConfig,
  resolveFalabellaLoginSurface,
} from "./falabella-login.js";

describe("isFalabellaLoginCall", () => {
  it("matches the BFF and the auth paths", () => {
    expect(isFalabellaLoginCall("https://bff.bancofalabella.cl/login/v2/authentication-web")).toBe(true);
    expect(isFalabellaLoginCall("https://www.bancofalabella.cl/oauth/token")).toBe(true);
    expect(isFalabellaLoginCall("https://www.bancofalabella.cl/narya/session")).toBe(true);
  });

  it("ignores analytics, assets and non-URLs", () => {
    expect(isFalabellaLoginCall("https://www.bancofalabella.cl/api/analytics")).toBe(false);
    expect(isFalabellaLoginCall("https://www.bancofalabella.cl/static/app.js")).toBe(false);
    expect(isFalabellaLoginCall("not a url")).toBe(false);
  });
});

describe("formatFalabellaLoginRut", () => {
  it("inserts a dash before the DV when the RUT has no separator", () => {
    expect(formatFalabellaLoginRut("123456789")).toBe("12345678-9");
  });

  it("strips dots and keeps an existing dash", () => {
    expect(formatFalabellaLoginRut("12.345.678-9")).toBe("12345678-9");
  });

  it("keeps K as the DV without forcing lowercase", () => {
    expect(formatFalabellaLoginRut("1234567K")).toBe("1234567-K");
  });

  it("formats a 7-digit body plus DV into 9 characters", () => {
    expect(formatFalabellaLoginRut("1234567-8")).toBe("1234567-8");
  });

  it("keeps an 8-digit body plus DV within the 10-char field, K included", () => {
    expect(formatFalabellaLoginRut("12345678K")).toBe("12345678-K");
    expect(formatFalabellaLoginRut("12345678K")).toHaveLength(10);
    expect(formatFalabellaLoginRut("123456789")).toHaveLength(10);
  });
});

describe("excludeLoanCalculator", () => {
  it("scopes every selector in the list away from the loan calculator", () => {
    expect(excludeLoanCalculator('#rut, input[name="rut"]')).toBe(
      '#rut:not([class*="loanCalculator"] *), input[name="rut"]:not([class*="loanCalculator"] *)',
    );
  });

  it("scopes the legacy RUT list so a rut-like simulator input cannot match", () => {
    const scoped = excludeLoanCalculator(FALABELLA_LOGIN_SELECTORS.legacyRut);
    expect(scoped.split(",")).toHaveLength(
      FALABELLA_LOGIN_SELECTORS.legacyRut.split(",").length,
    );
    for (const part of scoped.split(",")) {
      expect(part).toContain(':not([class*="loanCalculator"] *)');
    }
  });
});

describe("FALABELLA_LOGIN_SELECTORS", () => {
  it("targets the drawer RUT by id and name, not the loan-calculator placeholder", () => {
    expect(FALABELLA_LOGIN_SELECTORS.rut).toContain("#document");
    expect(FALABELLA_LOGIN_SELECTORS.rut).toContain('input[name="document"]');
    expect(FALABELLA_LOGIN_SELECTORS.rut).not.toContain("placeholder");
    expect(FALABELLA_LOGIN_SELECTORS.loanCalculator).toContain("loanCalculator");
  });

  it("targets the drawer password by id and name", () => {
    expect(FALABELLA_LOGIN_SELECTORS.password).toContain("#pass");
    expect(FALABELLA_LOGIN_SELECTORS.password).toContain('input[name="pass"]');
  });

  it("restricts the dropdown Ingresar to enabled buttons, so the drawer's disabled submit is not a dead end", () => {
    expect(FALABELLA_LOGIN_SELECTORS.enabledButton).toContain(":not([disabled])");
    expect(FALABELLA_LOGIN_SELECTORS.enabledButton.startsWith("button")).toBe(true);
    expect(FALABELLA_LOGIN_SELECTORS.submit).toContain('button[type="submit"]');
  });

  it("targets the legacy two-step RUT by id and name, not the drawer document field", () => {
    expect(FALABELLA_LOGIN_SELECTORS.legacyRut).toContain("#rut");
    expect(FALABELLA_LOGIN_SELECTORS.legacyRut).toContain('input[name="rut"]');
    expect(FALABELLA_LOGIN_SELECTORS.legacyRut).not.toContain("#document");
    expect(FALABELLA_LOGIN_SELECTORS.legacyRut).not.toContain("placeholder");
  });
});

describe("resolveFalabellaLoginSurface", () => {
  it("uses the drawer when its RUT is visible", () => {
    expect(resolveFalabellaLoginSurface({ drawerRutVisible: true, legacyRutVisible: false })).toBe("drawer");
  });

  it("prefers the drawer if both RUT fields are visible", () => {
    expect(resolveFalabellaLoginSurface({ drawerRutVisible: true, legacyRutVisible: true })).toBe("drawer");
  });

  it("falls back to the two-step form when only the legacy RUT is visible", () => {
    expect(resolveFalabellaLoginSurface({ drawerRutVisible: false, legacyRutVisible: true })).toBe("legacy");
  });

  it("returns unknown when neither RUT field is visible so the opener can retry", () => {
    expect(resolveFalabellaLoginSurface({ drawerRutVisible: false, legacyRutVisible: false })).toBe("unknown");
  });
});

describe("falabellaLoginIncomplete", () => {
  it("is incomplete when the login drawer is still open", () => {
    expect(falabellaLoginIncomplete({ loginFormVisible: true, publicHeaderVisible: false, anyCardVisible: false })).toBe(true);
  });

  it("is incomplete when only the public header shows and no product card rendered", () => {
    expect(falabellaLoginIncomplete({ loginFormVisible: false, publicHeaderVisible: true, anyCardVisible: false })).toBe(true);
  });

  it("trusts a visible product card over any public-site marker", () => {
    expect(falabellaLoginIncomplete({ loginFormVisible: true, publicHeaderVisible: true, anyCardVisible: true })).toBe(false);
  });

  it("does not flag an empty dashboard without public-site markers", () => {
    expect(falabellaLoginIncomplete({ loginFormVisible: false, publicHeaderVisible: false, anyCardVisible: false })).toBe(false);
  });

  it("uses a fixed error with no page text", () => {
    expect(FALABELLA_LOGIN_INCOMPLETE_ERROR).toMatch(/^Banco Falabella no completó el login/);
  });
});

describe("falabella login configs", () => {
  it("recognizes the login store, not the env config that only has datadog", () => {
    expect(isFalabellaLoginConfig({ datadog: { applicationId: "env" }, analytics: {} })).toBe(false);
    expect(isFalabellaLoginConfig({ "keys-flagr": "a", last_digit_rollout: "['0']" })).toBe(true);
    expect(isFalabellaLoginConfig('{"keys-flagr":true,"last_digit_rollout":"0"}')).toBe(true);
    expect(isFalabellaLoginConfig({ configs: { "keys-flagr": "a", last_digit_rollout: "[]" } })).toBe(true);
    expect(isFalabellaLoginConfig({ configs: null })).toBe(false);
    expect(isFalabellaLoginConfig({ document: "1", pass: "123456" })).toBe(false);
    expect(isFalabellaLoginConfig(null)).toBe(false);
    expect(isFalabellaLoginConfig("not-json")).toBe(false);
  });

  it("reads the login store on the form component and ignores an ancestor CMS payload", () => {
    const fields = { memoizedState: { document: "1", pass: "123456" }, next: null };
    expect(fiberHasFalabellaLoginConfig({ memoizedState: fields, return: null })).toBe(false);
    const loginStore = {
      memoizedState: { "keys-flagr": "a", last_digit_rollout: "['0']" },
      next: null,
    };
    const ancestorOnly = {
      type: "form",
      memoizedState: fields,
      return: {
        memoizedState: { memoizedState: loginStore.memoizedState, next: null },
        return: null,
      },
    };
    expect(fiberHasFalabellaLoginConfig(ancestorOnly)).toBe(false);
    expect(formOwnerHasFalabellaLoginConfig(ancestorOnly)).toBe(false);

    function DrawerFormLogin() {}
    const ownerReady = {
      type: "form",
      memoizedState: null,
      return: {
        type: "div",
        memoizedState: null,
        return: {
          type: DrawerFormLogin,
          memoizedState: {
            memoizedState: { datadog: { applicationId: "env" } },
            next: loginStore,
          },
          return: {
            memoizedState: { memoizedState: loginStore.memoizedState, next: null },
            return: null,
          },
        },
      },
    };
    expect(formOwnerHasFalabellaLoginConfig(ownerReady)).toBe(true);
    expect(formOwnerHasFalabellaLoginConfig({ type: "form", return: null })).toBe(false);
  });

  it("treats an errorMessage query as a bounced login, not a closed drawer", () => {
    expect(falabellaLoginBounced("https://www.bancofalabella.cl/?errorMessage=UNKNOWN_ERROR")).toBe(true);
    expect(falabellaLoginBounced("https://www.bancofalabella.cl/dashboard")).toBe(false);
    expect(falabellaLoginErrorCode("https://www.bancofalabella.cl/?errorMessage=UNKNOWN_ERROR")).toBe("UNKNOWN_ERROR");
    expect(falabellaLoginErrorCode("https://www.bancofalabella.cl/?errorMessage=USER_OR_PASSWORD_NOT_VALID&x=1")).toBe(
      "USER_OR_PASSWORD_NOT_VALID",
    );
    expect(falabellaLoginErrorCode("https://www.bancofalabella.cl/dashboard")).toBe(null);
    expect(FALABELLA_LOGIN_CONFIGS_ERROR).toMatch(/errorMessage/);
    expect(FALABELLA_LOGIN_REJECTED_ERROR).toMatch(/rechazar el llamado de login/);
  });

  it("never resubmits once the bank has answered the login call", () => {
    // A redirect onto ?errorMessage= after the call counts as answered.
    for (const loginAttempt of [1, 2, 3, 4]) {
      expect(falabellaLoginBounceAction({ loginAttempt, loginCallStarted: true })).toBe("rejected");
      expect(falabellaLoginMayRetry({ loginAttempt, loginCallStarted: true })).toBe(false);
    }

    let submissions = 0;
    for (let loginAttempt = 1; loginAttempt <= FALABELLA_LOGIN_BOUNCE_ATTEMPTS; loginAttempt++) {
      submissions += 1;
      const action = falabellaLoginBounceAction({ loginAttempt, loginCallStarted: true });
      if (action !== "retry") break;
    }
    expect(submissions).toBe(1);
    expect(FALABELLA_LOGIN_REJECTED_ERROR).toMatch(/rechazar el llamado de login/);
  });

  it("still retries a pre-call failure: page never loaded, or the login call never fired", () => {
    expect(FALABELLA_LOGIN_BOUNCE_ATTEMPTS).toBe(4);

    // Page never loaded, and a form failure before the call, share this gate.
    expect(falabellaLoginMayRetry({ loginAttempt: 1, loginCallStarted: false })).toBe(true);
    expect(falabellaLoginMayRetry({ loginAttempt: 2, loginCallStarted: false })).toBe(true);
    expect(falabellaLoginMayRetry({ loginAttempt: 3, loginCallStarted: false })).toBe(true);
    expect(falabellaLoginMayRetry({ loginAttempt: 4, loginCallStarted: false })).toBe(false);

    // Homepage bounce before the login call (configs never hydrated).
    expect(falabellaLoginBounceAction({ loginAttempt: 1, loginCallStarted: false })).toBe("retry");
    expect(falabellaLoginBounceAction({ loginAttempt: 2, loginCallStarted: false })).toBe("retry");
    expect(falabellaLoginBounceAction({ loginAttempt: 3, loginCallStarted: false })).toBe("retry");
    expect(falabellaLoginBounceAction({ loginAttempt: 4, loginCallStarted: false })).toBe("configs");

    let submissions = 0;
    for (let loginAttempt = 1; loginAttempt <= FALABELLA_LOGIN_BOUNCE_ATTEMPTS; loginAttempt++) {
      submissions += 1;
      if (!falabellaLoginMayRetry({ loginAttempt, loginCallStarted: false })) break;
    }
    expect(submissions).toBe(4);
    expect(FALABELLA_LOGIN_CONFIGS_ERROR).toMatch(/configuraciones de login sin hidratar/);
  });

  it("treats a started login call as a rejected request, not an empty store", () => {
    const signal = emptyFalabellaLoginCallSignal();
    expect(signal.loginCallStarted).toBe(false);
    noteFalabellaLoginConsole(signal, "unrelated");
    expect(signal.loginCallStarted).toBe(false);
    noteFalabellaLoginConsole(signal, "CALLING CLOUD!!");
    noteFalabellaLoginConsole(signal, "CALLING BFF!!");
    expect(signal.loginCallStarted).toBe(true);
    expect(signal.blockedStatus).toBe(null);

    const blocked = emptyFalabellaLoginCallSignal();
    noteFalabellaLoginResponse(blocked, {
      url: "https://bff.bancofalabella.cl/login/v2/authentication-web",
      status: 403,
    });
    expect(blocked.loginCallStarted).toBe(true);
    expect(blocked.blockedStatus).toBe(403);
    noteFalabellaLoginResponse(blocked, {
      url: "https://www.bancofalabella.cl/api/analytics",
      status: 500,
    });
    expect(blocked.blockedStatus).toBe(403);
    noteFalabellaLoginResponse(blocked, { url: "not a url", status: 500 });
    expect(blocked.blockedStatus).toBe(403);
  });

  it("keeps the in-page wait self-contained so Playwright can serialize it", () => {
    const src = falabellaDrawerConfigsReady.toString();
    expect(src).toContain("__reactFiber");
    expect(src).toContain("DrawerFormLogin");
    expect(src).toContain("keys-flagr");
    expect(src).toContain("last_digit_rollout");
    expect(src).toContain('typeof fiber.type === "function"');
    expect(src).not.toContain('"datadog" in');
    expect(src).not.toContain("isFalabellaLoginConfig");
    expect(src).not.toContain("fiberHasFalabellaLoginConfig");
    expect(src).not.toContain("formOwnerHasFalabellaLoginConfig");
  });
});
