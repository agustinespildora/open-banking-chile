import { describe, expect, it } from "vitest";
import {
  classifyDashboard,
  FALABELLA_DASHBOARD_ATTEMPTS,
  FALABELLA_NO_RETRY_ERROR,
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
