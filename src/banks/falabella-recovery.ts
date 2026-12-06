/** Dashboard checks per `ensureDashboardProducts` call when retries are on. */
export const FALABELLA_DASHBOARD_ATTEMPTS = 4;

export const FALABELLA_NO_RETRY_ERROR =
  "Banco Falabella no cargó los productos tras el login; no se reintenta (retryLogin: false).";

export type RecoveryAction = "click-retry" | "reload" | "give-up";

/**
 * What to do after a dashboard check misses. `attempt` is the zero-based index
 * of the check that just failed. With retries on, every one of the
 * `FALABELLA_DASHBOARD_ATTEMPTS` misses triggers a Reintentar click (when
 * visible) or a reload; `retryLogin: false` gives up on the first miss.
 */
export function nextRecoveryAction(input: {
  retryLogin?: boolean;
  attempt: number;
  retryVisible: boolean;
}): RecoveryAction {
  if (input.retryLogin === false) return "give-up";
  if (input.attempt >= FALABELLA_DASHBOARD_ATTEMPTS) return "give-up";
  return input.retryVisible ? "click-retry" : "reload";
}

/**
 * - `ready`: the requested product card is visible.
 * - `product-absent`: other product cards rendered, just not this one — the
 *   customer may simply not have that product.
 * - `bank-error`: the bank's Reintentar state is showing, or no product card
 *   rendered at all.
 */
export type DashboardState = "ready" | "product-absent" | "bank-error";

export function classifyDashboard(input: {
  targetVisible: boolean;
  anyCardVisible: boolean;
  retryVisible: boolean;
}): DashboardState {
  if (input.targetVisible) return "ready";
  if (input.retryVisible || !input.anyCardVisible) return "bank-error";
  return "product-absent";
}
