import type { Locator, Page } from "playwright-core";

/**
 * Public-site login drawer (Next.js `DrawerFormLogin`).
 * CSS module hashes change; keep IDs / names / aria labels as the stable keys.
 */
export const FALABELLA_LOGIN_SELECTORS = {
  drawer: '[class*="DrawerFormLogin_container"]',
  drawerForm: 'form[class*="DrawerFormLogin"]',
  rut: '#document, input[name="document"]',
  password: '#pass, input[name="pass"]',
  submit: '[class*="DrawerFormLogin"] button[type="submit"]',
  loanCalculator: '[class*="loanCalculator"]',
  legacyRut: '#rut, input[name="rut"], input[id*="rut" i]',
  enabledButton: "button:not([disabled])",
} as const;

export type FalabellaLoginSurface = "drawer" | "legacy" | "unknown";

/**
 * Scope a selector list so it cannot reach inside the home loan calculator.
 * That simulator carries its own RUT input (placeholder `RUT`, and ids like
 * `rut-simulador`), so an unscoped match makes the home page look like the
 * legacy login and the two-step form ends up filling the simulator.
 */
export function excludeLoanCalculator(selectorList: string): string {
  return selectorList
    .split(",")
    .map((sel) => `${sel.trim()}:not(${FALABELLA_LOGIN_SELECTORS.loanCalculator} *)`)
    .join(", ");
}

/** Decide drawer vs two-step form from which RUT field is on screen. Drawer wins if both are. */
export function resolveFalabellaLoginSurface(input: {
  drawerRutVisible: boolean;
  legacyRutVisible: boolean;
}): FalabellaLoginSurface {
  if (input.drawerRutVisible) return "drawer";
  if (input.legacyRutVisible) return "legacy";
  return "unknown";
}

/**
 * Still on the logged-out public site: the login drawer is open, or no
 * dashboard product card rendered while the public header ("Hazte cliente")
 * shows. A card on screen always means a session.
 */
export function falabellaLoginIncomplete(input: {
  loginFormVisible: boolean;
  publicHeaderVisible: boolean;
  anyCardVisible: boolean;
}): boolean {
  if (input.anyCardVisible) return false;
  return input.loginFormVisible || input.publicHeaderVisible;
}

export const FALABELLA_LOGIN_INCOMPLETE_ERROR =
  "Banco Falabella no completó el login: la página sigue en el sitio público.";

/**
 * The drawer submit handler bails out with
 * `/?errorMessage=UNKNOWN_ERROR` when its config store is still empty
 * ("store de configuraciones sin hidratar"). The Ingresar button enables
 * from a valid RUT and a 6-digit clave alone, so a click before that store
 * hydrates reloads the public homepage and looks like the form closed.
 * The same query is also what the site assigns when the login call itself
 * fails. That case is `FALABELLA_LOGIN_REJECTED_ERROR`, not this one.
 */
export const FALABELLA_LOGIN_CONFIGS_ERROR =
  "Banco Falabella no completó el login: el sitio recargó la portada con errorMessage (configuraciones de login sin hidratar).";

/**
 * Homepage bounce after the page already started the login call
 * (`CALLING CLOUD` / `CALLING BFF` / …), or after the bank answered it
 * (any login response, including a redirect onto `/?errorMessage=…`).
 * The RUT and clave are not sent again.
 */
export const FALABELLA_LOGIN_REJECTED_ERROR =
  "Banco Falabella no completó el login: el sitio recargó la portada con errorMessage después de rechazar el llamado de login.";

/**
 * Total login attempts while the login call has not started, including the
 * first. A page that never loaded, or a form that failed before the call,
 * uses the same cap.
 */
export const FALABELLA_LOGIN_BOUNCE_ATTEMPTS = 4;

export type FalabellaLoginBounceAction = "retry" | "rejected" | "configs";

/**
 * Retry only while the login call has not started and attempts remain.
 * Once the bank has the credentials, a further submit can lock the clave.
 */
export function falabellaLoginMayRetry(input: {
  loginAttempt: number;
  loginCallStarted: boolean;
}): boolean {
  return !input.loginCallStarted && input.loginAttempt < FALABELLA_LOGIN_BOUNCE_ATTEMPTS;
}

/**
 * After a homepage `errorMessage` bounce: retry only while the login call
 * never started, up to `FALABELLA_LOGIN_BOUNCE_ATTEMPTS`. Once the call
 * started, stop on that bounce. After the last pre-call bounce, the error
 * is configs (the store never hydrated).
 */
export function falabellaLoginBounceAction(input: {
  loginAttempt: number;
  loginCallStarted: boolean;
}): FalabellaLoginBounceAction {
  if (input.loginCallStarted) return "rejected";
  if (falabellaLoginMayRetry(input)) return "retry";
  return "configs";
}

/** True when the public site bounced the login back onto `/?errorMessage=…`. */
export function falabellaLoginBounced(url: string): boolean {
  return /[?&]errorMessage=/.test(url);
}

export type FalabellaLoginCallSignal = {
  loginCallStarted: boolean;
  blockedStatus: number | null;
};

export function emptyFalabellaLoginCallSignal(): FalabellaLoginCallSignal {
  return { loginCallStarted: false, blockedStatus: null };
}

/** The site logs `CALLING CLOUD!!` / `CALLING BFF!!` only after configs are truthy. */
export function noteFalabellaLoginConsole(signal: FalabellaLoginCallSignal, text: string): void {
  if (text.startsWith("CALLING ")) signal.loginCallStarted = true;
}

/**
 * A failed login response. Ignores every other request. Does not keep the URL.
 * Status is recorded only for HTTP errors.
 */
export function noteFalabellaLoginResponse(
  signal: FalabellaLoginCallSignal,
  input: { url: string; status: number },
): void {
  if (!isFalabellaLoginCall(input.url)) return;
  signal.loginCallStarted = true;
  if (input.status >= 400) signal.blockedStatus = input.status;
}

/** Requests that belong to the drawer's login call (BFF, OAuth, narya). */
export function isFalabellaLoginCall(url: string): boolean {
  let host = "";
  let path = "";
  try {
    const parsed = new URL(url);
    host = parsed.host;
    path = parsed.pathname;
  } catch {
    return false;
  }
  return (
    host === "bff.bancofalabella.cl" ||
    path.includes("/oauth") ||
    path.includes("/narya") ||
    path.includes("/login/")
  );
}

/**
 * The login store (or its JSON string) carries `keys-flagr` or
 * `last_digit_rollout`. The public env config also has `datadog` and is on
 * the fiber before that store hydrates, so `datadog` alone is not enough.
 * A zustand snapshot shaped `{ configs }` counts when `configs` is that store.
 */
export function isFalabellaLoginConfig(value: unknown): boolean {
  let current = value;
  if (typeof current === "string") {
    try {
      current = JSON.parse(current) as unknown;
    } catch {
      return false;
    }
  }
  if (!current || typeof current !== "object") return false;
  if ("configs" in current) {
    return isFalabellaLoginConfig((current as { configs: unknown }).configs);
  }
  return "keys-flagr" in current || "last_digit_rollout" in current;
}

type FalabellaFiberHook = { memoizedState?: unknown; next?: FalabellaFiberHook | null };
type FalabellaFiber = {
  type?: unknown;
  memoizedState?: FalabellaFiberHook | null;
  return?: FalabellaFiber | null;
};

/** Hooks on this fiber only. Ancestor CMS state is not the store the submit closure reads. */
export function fiberHasFalabellaLoginConfig(fiber: FalabellaFiber | null | undefined): boolean {
  let hook = fiber?.memoizedState ?? null;
  for (let steps = 0; steps < 30 && hook; steps += 1) {
    if (isFalabellaLoginConfig(hook.memoizedState)) return true;
    hook = hook.next ?? null;
  }
  return false;
}

/**
 * From the `<form>` host fiber, climb to the function component that rendered
 * it and read only that component's hooks. The layout above already holds the
 * CMS payload via `use(configsPromise)` before `setConfigs` copies it into the
 * store `DrawerFormLogin` closes over.
 */
export function formOwnerHasFalabellaLoginConfig(fiber: FalabellaFiber | null | undefined): boolean {
  let current = fiber ?? null;
  for (let depth = 0; depth < 15 && current; depth += 1) {
    if (typeof current.type === "function") return fiberHasFalabellaLoginConfig(current);
    current = current.return ?? null;
  }
  return false;
}

/**
 * In-page predicate. Self-contained so Playwright can serialize it: the
 * submit closure reads `configs` from the render that created it. The env
 * object and the layout `use()` payload both show up earlier and must not
 * count.
 */
export function falabellaDrawerConfigsReady(): boolean {
  const isConfig = (value: unknown): boolean => {
    let current = value;
    if (typeof current === "string") {
      try {
        current = JSON.parse(current) as unknown;
      } catch {
        return false;
      }
    }
    if (!current || typeof current !== "object") return false;
    if ("configs" in current) {
      return isConfig((current as { configs: unknown }).configs);
    }
    return "keys-flagr" in current || "last_digit_rollout" in current;
  };

  const form = document.querySelector('form[class*="DrawerFormLogin"]');
  if (!form) return false;
  const fiberKey = Object.keys(form).find((key) => key.startsWith("__reactFiber"));
  if (!fiberKey) return false;
  let fiber = (form as unknown as Record<string, FalabellaFiber | undefined>)[fiberKey] ?? null;
  for (let depth = 0; depth < 15 && fiber; depth += 1) {
    if (typeof fiber.type === "function") break;
    fiber = fiber.return ?? null;
  }
  if (!fiber || typeof fiber.type !== "function") return false;
  let hook = fiber.memoizedState ?? null;
  for (let steps = 0; steps < 30 && hook; steps += 1) {
    if (isConfig(hook.memoizedState)) return true;
    hook = hook.next ?? null;
  }
  return false;
}

/** Bank error id from `/?errorMessage=`, or null. Not the rest of the query. */
export function falabellaLoginErrorCode(url: string): string | null {
  const match = /[?&]errorMessage=([A-Za-z0-9_]+)/.exec(url);
  return match?.[1] ?? null;
}

/** RUT as `12345678-9` (max 10 chars on the new field). Dots and spaces stripped. */
export function formatFalabellaLoginRut(rut: string): string {
  const noDots = rut.trim().replace(/[.\s]/g, "");
  if (noDots.includes("-")) return noDots;
  if (noDots.length < 2) return noDots;
  return `${noDots.slice(0, -1)}-${noDots.slice(-1)}`;
}

async function fillReactInput(locator: Locator, value: string): Promise<void> {
  await locator.waitFor({ state: "visible", timeout: 15_000 });
  await locator.click();
  await locator.fill("");
  await locator.fill(value);
  if ((await locator.inputValue()) === value) {
    await locator.blur();
    return;
  }
  await locator.evaluate((el, next) => {
    const input = el as HTMLInputElement;
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    proto?.set?.call(input, next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await locator.blur();
}

function falabellaLegacyRutField(page: Page): Locator {
  return page.locator(excludeLoanCalculator(FALABELLA_LOGIN_SELECTORS.legacyRut)).first();
}

/**
 * The header dropdown opens with `Ingresar`, but so is the drawer's own submit
 * named, and that one starts disabled until React validates RUT and clave. If
 * the drawer is up and we just failed to find its RUT field, the disabled
 * submit is the only `Ingresar` on screen, so requiring an enabled button is
 * what keeps this from being a dead end.
 */
function enabledIngresarButton(page: Page): Locator {
  return page
    .getByRole("button", { name: /^ingresar$/i })
    .and(page.locator(FALABELLA_LOGIN_SELECTORS.enabledButton))
    .first();
}

async function waitForDrawerRut(rutField: Locator, timeout: number): Promise<boolean> {
  return rutField.waitFor({ state: "visible", timeout }).then(() => true).catch(() => false);
}

/**
 * Every click that tries to open the drawer is best effort. A control that is
 * missing, covered or permanently disabled must not abort the opener: it has to
 * keep going and, failing everything, hand over to the legacy two-step form.
 */
async function clickIfPossible(
  locator: Locator,
  label: string,
  debugLog: string[],
  timeout = 8_000,
): Promise<boolean> {
  try {
    await locator.click({ timeout });
    return true;
  } catch {
    debugLog.push(`[LOGIN] Could not click ${label}`);
    return false;
  }
}

export async function openFalabellaLoginDrawer(page: Page, debugLog: string[]): Promise<boolean> {
  const drawer = page.locator(FALABELLA_LOGIN_SELECTORS.drawer);
  const rutField = page.locator(FALABELLA_LOGIN_SELECTORS.rut).first();
  if (await drawer.isVisible().catch(() => false)) {
    debugLog.push("[LOGIN] Drawer already open");
    return rutField.isVisible().catch(() => false);
  }

  const headerLogin = page.getByRole("button", { name: /^mi cuenta$/i }).first();
  if (await headerLogin.isVisible({ timeout: 8_000 }).catch(() => false)) {
    debugLog.push("[LOGIN] Opening drawer via Mi Cuenta");
    await clickIfPossible(headerLogin, "Mi Cuenta", debugLog);
  } else {
    debugLog.push("[LOGIN] Mi Cuenta button not found, trying text match");
    await clickIfPossible(
      page.locator("a, button").filter({ hasText: /mi cuenta/i }).first(),
      "Mi cuenta (text match)",
      debugLog,
      10_000,
    );
  }

  if (await waitForDrawerRut(rutField, 12_000)) return true;

  const surface = resolveFalabellaLoginSurface({
    drawerRutVisible: await rutField.isVisible().catch(() => false),
    legacyRutVisible: await falabellaLegacyRutField(page).isVisible().catch(() => false),
  });
  switch (surface) {
    case "drawer":
      return true;
    case "legacy":
      return false;
    case "unknown":
      break;
    default: {
      const _exhaustive: never = surface;
      return _exhaustive;
    }
  }

  debugLog.push("[LOGIN] Drawer RUT not visible, trying dropdown Ingresar / Mi cuenta");
  const ingresar = enabledIngresarButton(page);
  if (await ingresar.isVisible().catch(() => false)) {
    await clickIfPossible(ingresar, "Ingresar", debugLog);
  }
  const miCuentaLink = page.getByRole("link", { name: /mi cuenta/i }).first();
  if (await miCuentaLink.isVisible().catch(() => false)) {
    await clickIfPossible(miCuentaLink, "Mi cuenta (dropdown)", debugLog);
  }

  if (await waitForDrawerRut(rutField, 12_000)) return true;

  debugLog.push("[LOGIN] Drawer RUT still not visible, will try legacy two-step form");
  return false;
}

export async function submitFalabellaDrawerLogin(
  page: Page,
  rut: string,
  password: string,
  debugLog: string[],
): Promise<void> {
  const formattedRut = formatFalabellaLoginRut(rut);
  debugLog.push(`[LOGIN] Filling drawer RUT (${formattedRut.length} chars, password ${password.length} chars)`);

  const rutInput = page.locator(FALABELLA_LOGIN_SELECTORS.rut).first();
  const passInput = page.locator(FALABELLA_LOGIN_SELECTORS.password).first();
  await fillReactInput(rutInput, formattedRut);
  await fillReactInput(passInput, password);

  const submit = page.locator(FALABELLA_LOGIN_SELECTORS.submit).first();
  await page.waitForFunction(
    (sel) => {
      const btn = document.querySelector(sel) as HTMLButtonElement | null;
      return !!btn && !btn.disabled;
    },
    FALABELLA_LOGIN_SELECTORS.submit,
    { timeout: 10_000 },
  ).catch(() => {
    debugLog.push("[LOGIN] Submit still disabled after fill, retrying with sequential typing");
  });

  if (await submit.isDisabled().catch(() => true)) {
    await rutInput.click();
    await rutInput.fill("");
    await rutInput.pressSequentially(formattedRut, { delay: 40 });
    await passInput.click();
    await passInput.fill("");
    await passInput.pressSequentially(password, { delay: 40 });
    await page.waitForFunction(
      (sel) => {
        const btn = document.querySelector(sel) as HTMLButtonElement | null;
        return !!btn && !btn.disabled;
      },
      FALABELLA_LOGIN_SELECTORS.submit,
      { timeout: 8_000 },
    );
  }

  debugLog.push("[LOGIN] Waiting for login configs to hydrate");
  const configsReady = await page
    .waitForFunction(falabellaDrawerConfigsReady, { timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!configsReady) {
    throw new Error(
      "Las configuraciones de login no hidrataron; no se envía el formulario (eso recarga la portada con errorMessage).",
    );
  }

  debugLog.push("[LOGIN] Clicking drawer Ingresar");
  await submit.click();
}

export async function submitFalabellaLegacyLogin(
  page: Page,
  rut: string,
  password: string,
  debugLog: string[],
): Promise<void> {
  const formattedRut = formatFalabellaLoginRut(rut);
  debugLog.push("[LOGIN] Using legacy two-step form");

  const rutField = falabellaLegacyRutField(page);
  await fillReactInput(rutField, formattedRut);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2000);

  const passField = page.locator('input[type="password"]').first();
  await fillReactInput(passField, password);

  const submitBtn = page.locator('button[type="submit"]').first();
  if (await submitBtn.isVisible().catch(() => false)) {
    await submitBtn.click();
  } else {
    await page.keyboard.press("Enter");
  }
}

export async function submitFalabellaLogin(
  page: Page,
  rut: string,
  password: string,
  debugLog: string[],
): Promise<void> {
  if (await openFalabellaLoginDrawer(page, debugLog)) {
    await submitFalabellaDrawerLogin(page, rut, password, debugLog);
    return;
  }

  await submitFalabellaLegacyLogin(page, rut, password, debugLog);
}
