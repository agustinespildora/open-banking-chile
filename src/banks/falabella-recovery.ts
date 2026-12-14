/** Dashboard checks per `ensureDashboardProducts` call when retries are on. */
export const FALABELLA_DASHBOARD_ATTEMPTS = 4;

/** Retries for CMR hop-2 (overview product row → movements view). */
export const FALABELLA_CMR_HOP2_ATTEMPTS = 3;

export const FALABELLA_NO_RETRY_ERROR =
  "Banco Falabella no cargó los productos tras el login; no se reintenta (retryLogin: false).";

export const FALABELLA_EMPTY_SCRAPE_ERROR =
  "Banco Falabella: login OK pero no se extrajo ningún movimiento de cuenta ni CMR.";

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

/**
 * Text when login succeeded but neither cuenta nor CMR yielded movements.
 * Callers must return `success: false` instead of a hollow empty payload.
 */
export function isEmptyFalabellaScrape(input: {
  accountMovements: number;
  cmrMovements: number;
}): boolean {
  return input.accountMovements <= 0 && input.cmrMovements <= 0;
}

/**
 * Visible overview-row text that should open CMR movements. Rejects bare
 * "Elite" promo/hidden anchors that lack a Mastercard/Visa/Tarjeta CMR cue
 * when the only match would be an empty "CMR" token without card brand — we
 * still accept "CMR Mastercard Elite" because brand is present.
 */
export function matchesCmrProductRowText(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  if (/tarjeta\s*cmr/i.test(normalized)) return true;
  if (/cmr\s*(mastercard|visa)/i.test(normalized)) return true;
  if (/cmr/i.test(normalized) && /(mastercard|visa|crédito|credito)/i.test(normalized)) return true;
  return false;
}

/** Heuristic: techbank overview (Mis Productos / cupos) is on screen. */
export function looksLikeCmrOverview(text: string): boolean {
  const t = text.replace(/\s+/g, " ");
  return (
    /mis productos/i.test(t) ||
    /cupo (de compras|utilizado|disponible)/i.test(t) ||
    (/cmr/i.test(t) && /cupo/i.test(t))
  );
}
