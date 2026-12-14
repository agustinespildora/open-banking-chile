import { describe, expect, it } from "vitest";
import {
  classifyDashboard,
  FALABELLA_CMR_HOP2_ATTEMPTS,
  FALABELLA_DASHBOARD_ATTEMPTS,
  FALABELLA_EMPTY_SCRAPE_ERROR,
  FALABELLA_NO_RETRY_ERROR,
  isEmptyFalabellaScrape,
  looksLikeCmrOverview,
  matchesCmrProductRowText,
  nextRecoveryAction,
  type RecoveryAction,
} from "./falabella-recovery.js";

/** Replays the ensureDashboardProducts loop for a dashboard that never renders. */
function actionsForPersistentMiss(retryLogin: boolean | undefined, retryVisible: (attempt: number) => boolean): RecoveryAction[] {
  const actions: RecoveryAction[] = [];
  for (let attempt = 0; attempt < FALABELLA_DASHBOARD_ATTEMPTS; attempt++) {
    const action = nextRecoveryAction({ retryLogin, attempt, retryVisible: retryVisible(attempt) });
    actions.push(action);
    if (action === "give-up") break;
  }
  return actions;
}

describe("nextRecoveryAction", () => {
  describe("retryLogin: false", () => {
    it("gives up after the first miss even when Reintentar is visible", () => {
      expect(nextRecoveryAction({ retryLogin: false, attempt: 0, retryVisible: true })).toBe("give-up");
      expect(nextRecoveryAction({ retryLogin: false, attempt: 0, retryVisible: false })).toBe("give-up");
    });

    it("never clicks Reintentar or reloads", () => {
      expect(actionsForPersistentMiss(false, () => true)).toEqual(["give-up"]);
      expect(actionsForPersistentMiss(false, () => false)).toEqual(["give-up"]);
    });
  });

  describe.each([undefined, true])("retryLogin: %s", (retryLogin) => {
    it("clicks Reintentar when visible, otherwise reloads", () => {
      expect(nextRecoveryAction({ retryLogin, attempt: 0, retryVisible: true })).toBe("click-retry");
      expect(nextRecoveryAction({ retryLogin, attempt: 0, retryVisible: false })).toBe("reload");
    });

    it("keeps the 4-attempt click-or-reload sequence", () => {
      expect(FALABELLA_DASHBOARD_ATTEMPTS).toBe(4);
      expect(actionsForPersistentMiss(retryLogin, (a) => a % 2 === 0)).toEqual([
        "click-retry",
        "reload",
        "click-retry",
        "reload",
      ]);
      expect(actionsForPersistentMiss(retryLogin, () => false)).toEqual(["reload", "reload", "reload", "reload"]);
    });

    it("gives up once the attempts are exhausted", () => {
      expect(nextRecoveryAction({ retryLogin, attempt: FALABELLA_DASHBOARD_ATTEMPTS, retryVisible: true })).toBe("give-up");
    });
  });
});

describe("classifyDashboard", () => {
  it("is ready when the target card is visible, whatever else is on screen", () => {
    expect(classifyDashboard({ targetVisible: true, anyCardVisible: true, retryVisible: false })).toBe("ready");
    expect(classifyDashboard({ targetVisible: true, anyCardVisible: false, retryVisible: true })).toBe("ready");
  });

  it("reports product-absent when other cards rendered normally", () => {
    expect(classifyDashboard({ targetVisible: false, anyCardVisible: true, retryVisible: false })).toBe("product-absent");
  });

  it("reports bank-error when Reintentar is showing, even next to other cards", () => {
    expect(classifyDashboard({ targetVisible: false, anyCardVisible: true, retryVisible: true })).toBe("bank-error");
    expect(classifyDashboard({ targetVisible: false, anyCardVisible: false, retryVisible: true })).toBe("bank-error");
  });

  it("reports bank-error when no product card rendered at all", () => {
    expect(classifyDashboard({ targetVisible: false, anyCardVisible: false, retryVisible: false })).toBe("bank-error");
  });
});

describe("FALABELLA_NO_RETRY_ERROR", () => {
  it("is a fixed Spanish message naming the option", () => {
    expect(FALABELLA_NO_RETRY_ERROR).toContain("retryLogin: false");
    expect(FALABELLA_NO_RETRY_ERROR).toMatch(/^Banco Falabella no cargó/);
  });
});

describe("isEmptyFalabellaScrape", () => {
  it("is empty only when both products yielded zero movements", () => {
    expect(isEmptyFalabellaScrape({ accountMovements: 0, cmrMovements: 0 })).toBe(true);
    expect(isEmptyFalabellaScrape({ accountMovements: 3, cmrMovements: 0 })).toBe(false);
    expect(isEmptyFalabellaScrape({ accountMovements: 0, cmrMovements: 2 })).toBe(false);
  });

  it("exposes a fixed Spanish fail-closed message", () => {
    expect(FALABELLA_EMPTY_SCRAPE_ERROR).toMatch(/^Banco Falabella: login OK/);
  });
});

describe("matchesCmrProductRowText", () => {
  it("accepts branded CMR product rows", () => {
    expect(matchesCmrProductRowText("CMR Mastercard ****1234")).toBe(true);
    expect(matchesCmrProductRowText("CMR Visa")).toBe(true);
    expect(matchesCmrProductRowText("Tarjeta CMR")).toBe(true);
    expect(matchesCmrProductRowText("CMR Mastercard Elite")).toBe(true);
  });

  it("rejects unrelated or empty text", () => {
    expect(matchesCmrProductRowText("")).toBe(false);
    expect(matchesCmrProductRowText("Cuenta Corriente")).toBe(false);
    expect(matchesCmrProductRowText("Mastercard")).toBe(false);
  });
});

describe("looksLikeCmrOverview", () => {
  it("detects Mis Productos / cupo copy", () => {
    expect(looksLikeCmrOverview("Mis Productos\nCupo de compras $1.000")).toBe(true);
    expect(looksLikeCmrOverview("CMR\nCupo disponible")).toBe(true);
    expect(looksLikeCmrOverview("Homepage marketing")).toBe(false);
  });
});

describe("FALABELLA_CMR_HOP2_ATTEMPTS", () => {
  it("retries hop-2 a few times before giving up", () => {
    expect(FALABELLA_CMR_HOP2_ATTEMPTS).toBeGreaterThanOrEqual(2);
  });
});
