import * as fs from "fs";
import * as path from "path";
import { chromium, type Browser, type ConsoleMessage, type Page, type Response } from "playwright-core";
import type { BankMovement, BankScraper, CreditCardBalance, MovementSource, ScrapeResult, ScraperOptions } from "../types.js";
import { MOVEMENT_SOURCE } from "../types.js";
import { DebugLog, delay, deduplicateAcrossSources, deduplicateMovements, findChrome, monthYearLabel, normalizeDate, normalizeOwner, normalizeInstallments, parseChileanAmount, createCartolaDateContext, applyMonthYearHeader, resolveCartolaDate } from "../utils.js";
import {
  FALABELLA_LOGIN_BOUNCE_ATTEMPTS,
  FALABELLA_LOGIN_CONFIGS_ERROR,
  FALABELLA_LOGIN_INCOMPLETE_ERROR,
  FALABELLA_LOGIN_REJECTED_ERROR,
  FALABELLA_LOGIN_SELECTORS,
  emptyFalabellaLoginCallSignal,
  falabellaLoginBounceAction,
  falabellaLoginBounced,
  falabellaLoginMayRetry,
  falabellaLoginErrorCode,
  falabellaLoginIncomplete,
  isFalabellaLoginCall,
  noteFalabellaLoginConsole,
  noteFalabellaLoginResponse,
  submitFalabellaLogin,
} from "./falabella-login.js";
import { saveFailureArtifacts } from "../debug-artifacts.js";
import {
  MAX_LOGIN_NETWORK_LINES,
  describeLoginResponse,
  isLoggableLoginResponse,
  urlHostPath,
} from "../login-network.js";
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
  type DashboardState,
} from "./falabella-recovery.js";

// ─── Constants ───────────────────────────────────────────────────

const BANK_URL = "https://www.bancofalabella.cl";
const MAX_PAGES = 20;
const CMR_WAIT_MS = 30_000;

// ─── Browser helpers ─────────────────────────────────────────────

async function launchPlaywright(options: ScraperOptions): Promise<{ browser: Browser; page: Page; debugLog: string[] }> {
  const { chromePath, headful, onDebug } = options;
  const debugLog: string[] = onDebug ? new DebugLog(onDebug) : [];

  const execPath = findChrome(chromePath);
  if (!execPath) {
    throw new Error(
      "No se encontró Chrome/Chromium. Instala Google Chrome o pasa chromePath.\n" +
      "  Ubuntu/Debian: sudo apt install google-chrome-stable\n" +
      "  macOS: brew install --cask google-chrome",
    );
  }

  const browser = await chromium.launch({
    executablePath: execPath,
    headless: !headful,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-blink-features=AutomationControlled",
      "--disable-notifications",
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  });

  // Hide automation signals
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  const page = await context.newPage();
  return { browser, page, debugLog };
}

async function screenshotIfEnabled(page: Page, name: string, enabled: boolean, debugLog: string[]): Promise<string | undefined> {
  if (!enabled) return undefined;
  const safeName = name.replace(/[/\\:*?"<>|]/g, "_");
  const dir = path.resolve("screenshots");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${safeName}.png`), fullPage: true });
  debugLog.push(`  Screenshot: ${safeName}.png`);
  return undefined;
}

// ─── Login ───────────────────────────────────────────────────────

async function login(
  page: Page,
  opts: {
    rut: string;
    password: string;
    debugLog: string[];
    doScreenshots: boolean;
    progress: (s: string) => void;
    retryLogin?: boolean;
    loginAttempt?: number;
  },
): Promise<{ success: true } | { success: false; error: string; screenshot?: string }> {
  const { rut, password, debugLog, doScreenshots, progress, retryLogin } = opts;
  const loginAttempt = opts.loginAttempt ?? 1;
  const retryPreCall = (why: string): boolean => {
    if (!falabellaLoginMayRetry({ loginAttempt, loginCallStarted: false })) return false;
    debugLog.push(
      `  ${why}; retrying login (attempt ${loginAttempt + 1} of ${FALABELLA_LOGIN_BOUNCE_ATTEMPTS})`,
    );
    return true;
  };
  debugLog.push("1. Navigating to bank homepage...");
  progress("Abriendo sitio del banco...");
  try {
    await page.goto(BANK_URL, { waitUntil: "domcontentloaded" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog.push(`  Homepage failed to load: ${message}`);
    if (retryPreCall("Page never loaded")) {
      return login(page, { ...opts, loginAttempt: loginAttempt + 1 });
    }
    return { success: false, error: `No se pudo abrir el sitio del banco: ${message}` };
  }
  await page.waitForLoadState("networkidle").catch(() => {});
  await delay(2000);

  // Dismiss banners/popups
  try {
    const acceptBtn = page.locator('button, a').filter({ hasText: /^(Aceptar|Entendido|Continuar)$/i }).first();
    if (await acceptBtn.isVisible({ timeout: 2000 }).catch(() => false)) await acceptBtn.click();
  } catch { /* no banner */ }
  await screenshotIfEnabled(page, "01-homepage", doScreenshots, debugLog);

  // The public site now renders the login form inside a right-side
  // `DrawerFormLogin` panel instead of navigating to a two-step modal, so RUT
  // and clave live on screen at the same time.
  debugLog.push("2. Opening login form...");
  progress("Ingresando a Mi cuenta...");
  const loginCall = emptyFalabellaLoginCallSignal();
  const onLoginConsole = (msg: ConsoleMessage) => {
    noteFalabellaLoginConsole(loginCall, msg.text());
  };
  const onLoginResponse = (res: Response) => {
    noteFalabellaLoginResponse(loginCall, { url: res.url(), status: res.status() });
  };
  // Separate from `onLoginResponse`: this one logs the status and a redacted
  // body excerpt. Both stay attached through the post-submit wait, because
  // the login call answers then.
  let networkLines = 0;
  const onLoginNetwork = (res: Response) => {
    const request = res.request();
    if (
      !isFalabellaLoginCall(res.url()) ||
      !isLoggableLoginResponse({ method: request.method(), resourceType: request.resourceType() }) ||
      networkLines >= MAX_LOGIN_NETWORK_LINES
    ) {
      return;
    }
    networkLines += 1;
    const status = res.status();
    const headers = res.headers();
    const readBody = status >= 300 && status < 400 ? Promise.resolve(null) : res.text().catch(() => null);
    void readBody.then((body) => {
      debugLog.push(
        describeLoginResponse({
          method: request.method(),
          url: res.url(),
          status,
          contentType: headers["content-type"] ?? "",
          location: headers["location"] ?? null,
          body,
        }),
      );
    });
  };
  page.on("console", onLoginConsole);
  page.on("response", onLoginResponse);
  page.on("response", onLoginNetwork);
  const detachLoginListeners = () => {
    page.off("console", onLoginConsole);
    page.off("response", onLoginResponse);
    page.off("response", onLoginNetwork);
  };
  try {
    await submitFalabellaLogin(page, rut, password, debugLog);
  } catch (err) {
    detachLoginListeners();
    const message = err instanceof Error ? err.message : String(err);
    debugLog.push(`  Login form failed: ${message}`);
    // The call may already have left the page if the click landed. Do not
    // type the credentials again once that happened.
    if (
      !loginCall.loginCallStarted &&
      retryPreCall("Login form failed before the login call")
    ) {
      return login(page, { ...opts, loginAttempt: loginAttempt + 1 });
    }
    await screenshotIfEnabled(page, "02-login-form", doScreenshots, debugLog);
    const ss = await page.screenshot().then((b) => b.toString("base64")).catch(() => undefined);
    return { success: false, error: `No se pudo completar el formulario de login: ${message}`, screenshot: ss };
  }
  await screenshotIfEnabled(page, "02-login-form", doScreenshots, debugLog);
  progress("Iniciando sesión...");

  // The response, and the redirect onto ?errorMessage=, arrive during this
  // wait. The signal listener has to stay attached until then, or a call the
  // bank already answered looks like it never started and the credentials go
  // out again.
  try {
    await page.waitForLoadState("networkidle").catch(() => {});
    await delay(8000);
  } finally {
    detachLoginListeners();
  }
  debugLog.push(`  Login network: ${networkLines} login response(s) seen; landed on ${urlHostPath(page.url())}`);
  await screenshotIfEnabled(page, "03-after-login", doScreenshots, debugLog);

  // Close post-login popups
  try {
    const closeBtn = page.getByRole("button", { name: "cerrar", exact: true });
    if (await closeBtn.isVisible({ timeout: 2000 }).catch(() => false)) await closeBtn.click();
  } catch { /* no popup */ }

  // Retry if products failed to load
  if (retryLogin === false) {
    if (await page.getByText("Reintentar").isVisible().catch(() => false)) {
      debugLog.push("  Products failed to load (Reintentar visible) — retryLogin: false, not retrying");
      const ss = await page.screenshot().then((b) => b.toString("base64")).catch(() => undefined);
      return { success: false, error: FALABELLA_NO_RETRY_ERROR, screenshot: ss };
    }
  } else {
    try {
      const retryBtn = page.getByText("Reintentar");
      if (await retryBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await retryBtn.click();
        await delay(5000);
      }
    } catch { /* products loaded fine */ }
  }

  // 2FA check
  const content = await page.content();
  if (content.toLowerCase().includes("clave dinámica") || content.toLowerCase().includes("segundo factor")) {
    const ss = (await page.screenshot()).toString("base64");
    return { success: false, error: "El banco pide clave dinámica (2FA).", screenshot: ss };
  }

  // Error check
  const errorText = await page.locator('[class*="error"], [class*="alert"], [role="alert"]')
    .first()
    .textContent({ timeout: 2000 })
    .catch(() => null);
  if (errorText && errorText.trim().length > 5 && errorText.trim().length < 200) {
    const ss = (await page.screenshot()).toString("base64");
    return { success: false, error: `Error del banco: ${errorText.trim()}`, screenshot: ss };
  }

  if (falabellaLoginBounced(page.url())) {
    const code = falabellaLoginErrorCode(page.url());
    const ss = await page.screenshot().then((b) => b.toString("base64")).catch(() => undefined);
    if (loginCall.loginCallStarted) {
      debugLog.push(
        loginCall.blockedStatus
          ? `  Homepage reloaded with errorMessage=${code ?? "(none)"} after the login call (HTTP ${loginCall.blockedStatus})`
          : `  Homepage reloaded with errorMessage=${code ?? "(none)"} after the login call`,
      );
    } else {
      debugLog.push(
        code
          ? `  Homepage reloaded with errorMessage=${code} before the login call`
          : "  Homepage reloaded with errorMessage before the login call",
      );
    }
    const bounceAction = falabellaLoginBounceAction({
      loginAttempt,
      loginCallStarted: loginCall.loginCallStarted,
    });
    if (bounceAction === "retry") {
      debugLog.push(
        `  Retrying login (attempt ${loginAttempt + 1} of ${FALABELLA_LOGIN_BOUNCE_ATTEMPTS}); the login call never started`,
      );
      return login(page, { ...opts, loginAttempt: loginAttempt + 1 });
    }
    if (bounceAction === "rejected") {
      debugLog.push("  Login call already answered; not resubmitting RUT and clave");
    }
    return {
      success: false,
      error: bounceAction === "rejected" ? FALABELLA_LOGIN_REJECTED_ERROR : FALABELLA_LOGIN_CONFIGS_ERROR,
      screenshot: ss,
    };
  }

  if (await page.locator(FALABELLA_LOGIN_SELECTORS.password).first().isVisible().catch(() => false)) {
    debugLog.push("  Login form still open after submit");
    const ss = await page.screenshot().then((b) => b.toString("base64")).catch(() => undefined);
    return { success: false, error: FALABELLA_LOGIN_INCOMPLETE_ERROR, screenshot: ss };
  }

  debugLog.push("6. Login OK!");
  progress("Sesión iniciada correctamente");
  return { success: true };
}

// ─── Modal / overlay dismissal ───────────────────────────────────

/**
 * Banco Falabella shows a post-login marketing modal (`#modal-message` with a
 * `ModalMessage_overlay`) that sits on top of the page and intercepts pointer
 * events, breaking account/CMR navigation. Dismiss it (close button → Escape →
 * force-hide) before clicking anything underneath. The CSS-module class hashes
 * are matched by substring so they survive build-hash changes.
 */
async function dismissOverlays(page: Page, debugLog: string[]): Promise<void> {
  // The modal ("En estos momentos no podemos atender...") mounts a moment after
  // the dashboard renders, so poll briefly for its "Entendido" button.
  let dismissed = false;
  for (let i = 0; i < 8; i++) {
    const btn = page
      .getByRole("button", { name: /^(entendido|aceptar|continuar|cerrar)$/i })
      .first();
    if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
      await btn.click({ timeout: 1500, force: true }).catch(() => {});
      debugLog.push("  Dismissed post-login modal (button)");
      dismissed = true;
      await delay(400);
      break;
    }
    await delay(400);
  }

  // Belt-and-suspenders: inject a persistent rule so the overlay can never
  // intercept pointer events, even if it re-mounts after this point. CSS-module
  // class hashes are matched by substring so they survive build-hash changes.
  await page
    .addStyleTag({
      content:
        "#modal-message,[class*='ModalMessage_overlay'],[class*='ModalMessage_show']{display:none !important;pointer-events:none !important;visibility:hidden !important;}",
    })
    .catch(() => {});

  if (!dismissed) debugLog.push("  No post-login modal found (style neutralizer injected)");
}

/**
 * Visible CMR product card on the www dashboard (hop 1 into techbank-client).
 */
function cmrDashboardCard(page: Page) {
  return page
    .locator("a[id^='cardDetail'], a.div-product")
    .filter({ hasText: /CMR/i })
    .filter({ visible: true })
    .first()
    .or(
      page
        .locator("a, button, div.product-name, [class*='product-name']")
        .filter({ hasText: /CMR\s*(Mastercard|Visa)|Tarjeta\s*CMR/i })
        .filter({ visible: true })
        .first(),
    );
}

/** Any product card on the www dashboard. */
function anyDashboardCard(page: Page) {
  return page
    .locator("a[id^='cardDetail'], a.div-product")
    .filter({ visible: true })
    .first()
    .or(page.getByRole("link", { name: /Cuenta Corriente \d/ }).first());
}

async function isLoginIncomplete(page: Page): Promise<boolean> {
  return falabellaLoginIncomplete({
    loginFormVisible: await page.locator(FALABELLA_LOGIN_SELECTORS.password).first().isVisible().catch(() => false),
    publicHeaderVisible: await page.getByRole("button", { name: /^hazte cliente$/i }).first().isVisible().catch(() => false),
    anyCardVisible: await anyDashboardCard(page).first().isVisible().catch(() => false),
  });
}

/**
 * The www dashboard product cards (Cuenta Corriente, CMR Mastercard, …)
 * lazy-load and sometimes fail to render after navigating back to the
 * dashboard — the page shows the "no podemos atender / Reintentar" state
 * instead. Poll for a product card and, if missing, click Reintentar and/or
 * reload, retrying a few times.
 *
 * When `requirePattern` is set, wait until a *matching* card is visible (not
 * just any card). After account scraping only Cuenta Corriente may re-render
 * while CMR stays missing — passing `/CMR/i` avoids a false early return.
 *
 * With `retryLogin: false` it checks once (really waiting for the card, since
 * `isVisible` ignores its timeout) and never clicks Reintentar or reloads.
 */
async function ensureDashboardProducts(
  page: Page,
  debugLog: string[],
  opts?: { requirePattern?: RegExp; label?: string; retryLogin?: boolean },
): Promise<DashboardState> {
  const label = opts?.label ?? "product card";
  const requirePattern = opts?.requirePattern;
  const retryLogin = opts?.retryLogin;

  const anyCard = anyDashboardCard(page);

  const targetCard = requirePattern
    ? page
        .locator("a[id^='cardDetail'], a.div-product")
        .filter({ hasText: requirePattern })
        .filter({ visible: true })
        .first()
        .or(
          requirePattern.test("CMR")
            ? cmrDashboardCard(page)
            : page.getByRole("link", { name: /Cuenta Corriente \d/ }).first(),
        )
    : anyCard;

  const retry = page.getByRole("button", { name: /reintentar/i }).first()
    .or(page.getByText(/reintentar/i).first());
  // `.or()` unions can match two elements, and strict-mode visibility checks
  // then throw (read as "not visible"); the single no-retry check can't afford that.
  const isRetryVisible = () => retryLogin === false
    ? retry.first().isVisible().catch(() => false)
    : retry.isVisible({ timeout: 1500 }).catch(() => false);

  for (let attempt = 0; attempt < FALABELLA_DASHBOARD_ATTEMPTS; attempt++) {
    // Lazy cards often appear only after scrolling the product strip.
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await delay(500);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await delay(500);
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const targetVisible = retryLogin === false
      ? await targetCard.first().waitFor({ state: "visible", timeout: 12000 }).then(() => true, () => false)
      : await targetCard.isVisible({ timeout: 12000 }).catch(() => false);
    if (targetVisible) {
      if (attempt > 0) {
        debugLog.push(`  Dashboard ${label} visible (after ${attempt} retr${attempt === 1 ? "y" : "ies"})`);
      }
      return "ready";
    }

    const action = nextRecoveryAction({ retryLogin, attempt, retryVisible: await isRetryVisible() });
    if (action === "give-up") break;

    debugLog.push(`  Dashboard ${label} not visible — recovery attempt ${attempt + 1}`);
    if (action === "click-retry") {
      await retry.click({ force: true }).catch(() => {});
      await delay(4000);
    } else {
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForLoadState("networkidle").catch(() => {});
      await delay(4000);
      await dismissOverlays(page, debugLog);
    }
  }
  const state = classifyDashboard({
    targetVisible: false,
    anyCardVisible: await anyCard.first().isVisible().catch(() => false),
    retryVisible: await isRetryVisible(),
  });
  if (retryLogin === false) {
    debugLog.push(`  Dashboard ${label} not visible (${state}) — retryLogin: false, no recovery`);
  } else {
    debugLog.push(`  Dashboard ${label} still not visible after retries`);
  }
  return state;
}

// ─── Account movements ──────────────────────────────────────────

async function scrapeAccountMovements(page: Page, debugLog: string[], doScreenshots: boolean, progress: (s: string) => void): Promise<{ movements: BankMovement[]; balance?: number }> {
  debugLog.push("7. [Cuenta] Looking for account...");
  progress("Buscando cartola de cuenta...");

  // Dismiss the post-login modal overlay that intercepts navigation clicks.
  await dismissOverlays(page, debugLog);

  // Try clicking on Cuenta Corriente product card
  const ccLink = page.getByRole("link", { name: /Cuenta Corriente \d/ });
  let navigated = false;

  if (await ccLink.isVisible({ timeout: 5000 }).catch(() => false)) {
    navigated = await ccLink.click({ timeout: 10_000 }).then(() => true, () => false);
    if (navigated) {
      await page.waitForLoadState("networkidle").catch(() => {});
      await delay(3000);
    } else {
      debugLog.push("  [Cuenta] Could not click Cuenta Corriente card");
    }
  }

  if (!navigated) {
    // Fallback: try clicking Cartola/Movimientos text links
    for (const text of ["cartola", "últimos movimientos", "movimientos", "estado de cuenta"]) {
      const link = page.locator("a, button, [role='tab']").filter({ hasText: new RegExp(text, "i") }).first();
      if (await link.isVisible({ timeout: 2000 }).catch(() => false)) {
        try {
          await link.click({ timeout: 10_000 });
          await delay(4000);
          navigated = true;
          break;
        } catch { /* try next */ }
      }
    }
  }

  if (!navigated) {
    // Try clicking any account-like element
    const acctEl = page.locator("a, div, button").filter({ hasText: /cuenta corriente|cuenta vista/i }).first();
    if (await acctEl.isVisible({ timeout: 3000 }).catch(() => false)) {
      if (await acctEl.click({ timeout: 10_000 }).then(() => true, () => false)) await delay(4000);
    }
  }

  await screenshotIfEnabled(page, "05-account-movements", doScreenshots, debugLog);

  // Expand date range if possible
  await tryExpandDateRange(page, debugLog);

  // Extract movements via pagination
  progress("Extrayendo movimientos de cuenta...");
  const movements = await paginateAccountMovements(page, debugLog);
  debugLog.push(`8. [Cuenta] Extracted ${movements.length} movements`);
  progress(`Cuenta: ${movements.length} movimientos encontrados`);

  // Extract balance
  let balance: number | undefined;
  if (movements.length > 0 && movements[0].balance > 0) {
    balance = movements[0].balance;
  }
  if (balance === undefined) {
    const bodyText = await page.locator("body").textContent().catch(() => "");
    const match = bodyText?.match(/Saldo disponible[\s\S]{0,50}\$\s*([\d.]+)/i);
    if (match) balance = parseInt(match[1].replace(/[^0-9]/g, ""), 10);
  }

  return { movements, balance };
}

async function tryExpandDateRange(page: Page, debugLog: string[]): Promise<void> {
  try {
    const selects = page.locator("select");
    const count = await selects.count();
    for (let i = 0; i < count; i++) {
      const sel = selects.nth(i);
      const options = await sel.locator("option").allTextContents();
      for (const text of options) {
        const lower = text.toLowerCase();
        if (lower.includes("todos") || lower.includes("último mes") || lower.includes("30 día") || lower.includes("mes anterior")) {
          await sel.selectOption({ label: text });
          debugLog.push(`  Changed select to "${text}"`);
          await delay(3000);
          break;
        }
      }
    }
  } catch { /* best effort */ }
}

async function extractMovementsFromPage(page: Page): Promise<BankMovement[]> {
  type RawRow = {
    rawDate: string;
    rowText: string;
    description: string;
    amount: number;
    balance: number;
    cellCount: number;
  };

  const rawRows = await page.evaluate(() => {
    const results: RawRow[] = [];
    const tables = Array.from(document.querySelectorAll("table"));
    for (const table of tables) {
      const rows = Array.from(table.querySelectorAll("tr"));
      if (rows.length < 2) continue;

      let dateIdx = 0, descIdx = 1, cargoIdx = -1, abonoIdx = -1, amountIdx = -1, balanceIdx = -1;
      let hasHeader = false;

      for (const row of rows) {
        const headers = row.querySelectorAll("th");
        if (headers.length < 2) continue;
        const hTexts = Array.from(headers).map(h => (h as HTMLElement).innerText?.trim().toLowerCase() || "");
        if (!hTexts.some(h => h.includes("fecha"))) continue;
        hasHeader = true;
        dateIdx = hTexts.findIndex(h => h.includes("fecha"));
        descIdx = hTexts.findIndex(h => h.includes("descrip") || h.includes("detalle") || h.includes("glosa"));
        cargoIdx = hTexts.findIndex(h => h.includes("cargo") || h.includes("débito"));
        abonoIdx = hTexts.findIndex(h => h.includes("abono") || h.includes("crédito"));
        amountIdx = hTexts.findIndex(h => h === "monto" || h.includes("importe"));
        balanceIdx = hTexts.findIndex(h => h.includes("saldo"));
        break;
      }
      if (!hasHeader) continue;

      for (const row of rows) {
        const cells = row.querySelectorAll("td");
        const vals = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim() || "");
        const rowText = vals.filter(Boolean).join(" ");

        if (cells.length < 3) {
          if (rowText) {
            results.push({
              rawDate: "",
              rowText,
              description: "",
              amount: 0,
              balance: 0,
              cellCount: cells.length,
            });
          }
          continue;
        }

        const rawDate = vals[dateIdx] || "";
        const description = descIdx >= 0 ? (vals[descIdx] || "") : "";
        let amountStr = "";
        if (cargoIdx >= 0 && vals[cargoIdx]?.replace(/\s/g, "")) {
          amountStr = `-${vals[cargoIdx]}`;
        } else if (abonoIdx >= 0 && vals[abonoIdx]?.replace(/\s/g, "")) {
          amountStr = vals[abonoIdx];
        } else if (amountIdx >= 0) {
          amountStr = vals[amountIdx] || "";
        }
        if (!amountStr) continue;

        const balStr = balanceIdx >= 0 ? (vals[balanceIdx] || "") : "";

        function parseCLP(text: string): number {
          const clean = text.replace(/[^0-9.,-]/g, "");
          if (!clean) return 0;
          const isNeg = clean.startsWith("-") || text.includes("-$");
          const norm = clean.replace(/-/g, "").replace(/\./g, "").replace(",", ".");
          const val = parseInt(norm, 10) || 0;
          return isNeg ? -val : val;
        }

        results.push({
          rawDate,
          rowText,
          description,
          amount: parseCLP(amountStr),
          balance: parseCLP(balStr),
          cellCount: cells.length,
        });
      }
    }
    return results;
  });

  let ctx = createCartolaDateContext();
  const movements: BankMovement[] = [];

  for (const row of rawRows) {
    if (row.cellCount < 3) {
      const nextCtx = applyMonthYearHeader(row.rowText, ctx);
      if (nextCtx) {
        ctx = nextCtx;
      }
      continue;
    }

    const { date, ctx: nextCtx } = resolveCartolaDate(row.rawDate, ctx);
    ctx = nextCtx;
    if (!date) continue;

    movements.push({
      date: normalizeDate(date),
      description: row.description,
      amount: row.amount,
      balance: row.balance,
      source: MOVEMENT_SOURCE.account as MovementSource,
    });
  }

  return movements.filter(m => m.description || m.amount !== 0);
}

async function paginateAccountMovements(page: Page, debugLog: string[]): Promise<BankMovement[]> {
  const all: BankMovement[] = [];

  for (let i = 0; i < MAX_PAGES; i++) {
    const movements = await extractMovementsFromPage(page);
    all.push(...movements);
    // Without a movements table, "Ver más" is a promo link on whatever page
    // this is (the public home has one that opens the app page in a new tab).
    if (movements.length === 0) break;

    // Try clicking "Siguiente" or "Ver más"
    let clicked = false;
    for (const text of ["siguiente", "ver más", "mostrar más"]) {
      const btn = page.locator("button, a:not([target='_blank'])").filter({ hasText: new RegExp(text, "i") }).first();
      if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
        const disabled = await btn.isDisabled().catch(() => true);
        if (!disabled) {
          if (!(await btn.click({ timeout: 10_000 }).then(() => true, () => false))) {
            debugLog.push(`  Pagination: could not click "${text}", stopping`);
            break;
          }
          await delay(2500);
          clicked = true;
          debugLog.push(`  Pagination: loaded page ${i + 2}`);
          break;
        }
      }
    }
    if (!clicked) break;
  }

  return deduplicateMovements(all);
}

// ─── CMR credit card ────────────────────────────────────────────

async function scrapeCreditCard(page: Page, debugLog: string[], doScreenshots: boolean, progress: (s: string) => void, ownerFilter: string, retryLogin?: boolean): Promise<{ movements: BankMovement[]; creditCard: CreditCardBalance; dashboard: DashboardState }> {
  const creditCard: CreditCardBalance = { label: "CMR" };
  const allMovements: BankMovement[] = [];

  debugLog.push("9. [CMR] Looking for CMR card...");
  progress("Navegando a tarjeta de crédito...");

  // Hop 1: click the CMR product card on the www dashboard. This opens the
  // separate "techbank-client" app on its product overview ("Mis Productos").
  // Navigating to the techbank URL directly does NOT work — it bounces to the
  // public (unauthenticated) homepage — so a click from the dashboard is
  // required. Use a visible-only filter so the hidden "CMR Mastercard Elite"
  // links never shadow the real product card.
  const dashboard = await ensureDashboardProducts(page, debugLog, {
    requirePattern: /CMR/i,
    label: "CMR card",
    retryLogin,
  });
  const cmrLink = retryLogin === false ? cmrDashboardCard(page).first() : cmrDashboardCard(page);

  if (dashboard !== "ready" || !(await cmrLink.isVisible({ timeout: 5000 }).catch(() => false))) {
    debugLog.push("  [CMR] No CMR card found on dashboard");
    return { movements: [], creditCard, dashboard };
  }

  await cmrLink.click({ force: true }).catch(() => {});
  await page.waitForLoadState("networkidle").catch(() => {});
  await delay(5000);
  await screenshotIfEnabled(page, "06-cmr-overview", doScreenshots, debugLog);

  // Cupos (Cupo de compras / utilizado / disponible) are shown on this overview.
  const cupoData = await extractCupos(page, debugLog);
  if (cupoData) Object.assign(creditCard, cupoData);

  // Hop 2: click the CMR Mastercard product row on the overview to open the
  // movements page (tabs: "Últimos movimientos" / "Movimientos facturados").
  const hop2 = await ensureCmrMovementsView(page, debugLog);
  await screenshotIfEnabled(page, "06-cmr-card", doScreenshots, debugLog);
  if (!hop2) {
    await saveFailureArtifacts(page, { bank: "falabella", label: "cmr-hop2", debugLog });
    return { movements: [], creditCard, dashboard: "ready" };
  }

  // Wait for the movements tables to render (light DOM on the techbank app).
  await waitForCmrContent(page, CMR_WAIT_MS);

  // Owner filter
  if (ownerFilter !== "B") {
    await page.evaluate(({ host, value }: { host: string; value: string }) => {
      const shadowEl = document.querySelector(host) as Element & { shadowRoot?: ShadowRoot };
      const root = shadowEl?.shadowRoot || document;
      const select = root.querySelector("select[name='searchownership']") as HTMLSelectElement | null;
      if (select) { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); }
    }, { host: "credit-card-movements", value: ownerFilter });
    await waitForCmrContent(page, CMR_WAIT_MS);
  }

  // ── No facturados (default tab) ────────────────────────────────
  debugLog.push("10. [CMR] Extracting unbilled movements...");
  progress("Extrayendo movimientos TC por facturar...");

  // Extract billing period info
  const unbilledInfo = await extractUnbilledPeriodInfo(page);
  if (unbilledInfo.nextBillingDate) creditCard.nextBillingDate = normalizeDate(unbilledInfo.nextBillingDate);
  if (unbilledInfo.nextDueDate) creditCard.nextDueDate = normalizeDate(unbilledInfo.nextDueDate);
  if (unbilledInfo.periodExpenses !== undefined) creditCard.periodExpenses = unbilledInfo.periodExpenses;

  const unbilledMovements = await paginateCmrMovements(page, MOVEMENT_SOURCE.credit_card_unbilled, debugLog);
  debugLog.push(`  Unbilled: ${unbilledMovements.length} movements`);
  allMovements.push(...unbilledMovements);

  await screenshotIfEnabled(page, "07-cmr-no-facturados", doScreenshots, debugLog);

  // ── Facturados tab ─────────────────────────────────────────────
  debugLog.push("11. [CMR] Switching to facturados tab...");
  progress("Extrayendo movimientos TC facturados...");

  const tabClicked = await clickCmrTab(page, debugLog);
  if (tabClicked) {
    await delay(2000);
    await waitForCmrContent(page, CMR_WAIT_MS);
    await delay(3000);
    await screenshotIfEnabled(page, "07-cmr-facturados", doScreenshots, debugLog);

    // Extract last statement info
    const billedInfo = await extractBilledStatementInfo(page);
    if (billedInfo.billingDate && billedInfo.billedAmount && billedInfo.dueDate) {
      creditCard.lastStatement = {
        billingDate: normalizeDate(billedInfo.billingDate),
        billedAmount: billedInfo.billedAmount,
        dueDate: normalizeDate(billedInfo.dueDate),
        minimumPayment: billedInfo.minimumPayment,
      };
      creditCard.billingPeriod = monthYearLabel(creditCard.lastStatement.billingDate);
    }

    const billedMovements = await paginateCmrMovements(page, MOVEMENT_SOURCE.credit_card_billed, debugLog);
    debugLog.push(`  Billed: ${billedMovements.length} movements`);
    allMovements.push(...billedMovements);
  }

  // Tag movements with card mask
  const cardMask = creditCard.label.match(/\*{4}\d{4}/)?.[0];
  const tagged = cardMask ? allMovements.map(m => ({ ...m, card: cardMask })) : allMovements;
  creditCard.movements = deduplicateAcrossSources(deduplicateMovements(tagged));

  return { movements: creditCard.movements, creditCard, dashboard };
}

// ─── CMR Shadow DOM helpers ─────────────────────────────────────

/**
 * Wait until a movements table with at least one data cell is present. The
 * current Falabella "techbank-client" app renders the tables in the light DOM
 * (Angular emulated encapsulation), so we search the document and any shadow
 * roots (legacy `credit-card-movements` web component) for robustness.
 */
async function waitForCmrContent(page: Page, timeoutMs: number): Promise<void> {
  try {
    await page.waitForFunction(() => {
      function collectRoots(root: Document | ShadowRoot | Element, acc: Array<Document | ShadowRoot | Element>): Array<Document | ShadowRoot | Element> {
        acc.push(root);
        for (const child of Array.from((root as ParentNode).querySelectorAll("*"))) {
          const sr = (child as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
          if (sr) collectRoots(sr, acc);
        }
        return acc;
      }
      return collectRoots(document, []).some(
        r => (r as ParentNode).querySelectorAll("table tbody tr td").length > 0,
      );
    }, undefined, { timeout: timeoutMs });
  } catch { /* timeout */ }
  await delay(500);
}

/** True when at least one populated movements table is on the page. */
async function cmrTablesPresent(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    function collectRoots(root: Document | ShadowRoot | Element, acc: Array<Document | ShadowRoot | Element>): Array<Document | ShadowRoot | Element> {
      acc.push(root);
      for (const child of Array.from((root as ParentNode).querySelectorAll("*"))) {
        const sr = (child as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
        if (sr) collectRoots(sr, acc);
      }
      return acc;
    }
    return collectRoots(document, []).some(
      r => (r as ParentNode).querySelectorAll("table tbody tr td").length > 0,
    );
  }).catch(() => false);
}

/** Wait until the techbank overview shows product/cupo content (not a blank shell). */
async function waitForCmrOverview(page: Page, timeoutMs: number): Promise<boolean> {
  try {
    await page.waitForFunction(
      () => {
        const text = document.body?.innerText || "";
        const compact = text.replace(/\s+/g, " ");
        return (
          /mis productos/i.test(compact) ||
          /cupo (de compras|utilizado|disponible)/i.test(compact) ||
          (/cmr/i.test(compact) && /cupo/i.test(compact))
        );
      },
      undefined,
      { timeout: timeoutMs },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Click a visible CMR product row on the overview. Uses evaluate + the shared
 * text matcher so brand/spacing variants survive CSS-module changes; hidden
 * promo anchors are skipped via getBoundingClientRect / checkVisibility.
 */
async function clickCmrProductRow(page: Page, debugLog: string[]): Promise<boolean> {
  const clicked = await page.evaluate(() => {
    function isVisible(el: Element): boolean {
      const html = el as HTMLElement;
      if (html.checkVisibility) {
        try {
          if (!html.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } catch { /* older engines */ }
      }
      const r = html.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const style = window.getComputedStyle(html);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
      return true;
    }

    function matches(text: string): boolean {
      const normalized = text.replace(/\s+/g, " ").trim();
      if (!normalized) return false;
      if (/tarjeta\s*cmr/i.test(normalized)) return true;
      if (/cmr\s*(mastercard|visa)/i.test(normalized)) return true;
      if (/cmr/i.test(normalized) && /(mastercard|visa|crédito|credito)/i.test(normalized)) return true;
      return false;
    }

    const candidates = Array.from(
      document.querySelectorAll("a, button, tr, [role='row'], [role='link'], div, span, li"),
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = (el as HTMLElement).innerText?.trim() || el.textContent?.trim() || "";
      // Prefer short product-row labels over huge page sections.
      if (text.length > 180) continue;
      if (!matches(text)) continue;
      (el as HTMLElement).click();
      return text.slice(0, 80);
    }
    return null;
  });

  if (clicked) {
    debugLog.push(`  [CMR] Clicked overview row: "${clicked}"`);
    return true;
  }
  return false;
}

/** Fallback: open movements tabs/links if the product row never appears. */
async function clickCmrMovementsShortcut(page: Page, debugLog: string[]): Promise<boolean> {
  for (const pattern of [
    /últimos\s+movimientos/i,
    /movimientos\s+no\s+facturados/i,
    /movimientos\s+facturados/i,
    /^movimientos$/i,
  ]) {
    const link = page
      .locator("a, button, [role='tab'], [role='link']")
      .filter({ hasText: pattern })
      .filter({ visible: true })
      .first();
    if (await link.isVisible({ timeout: 1500 }).catch(() => false)) {
      await link.click({ force: true }).catch(() => {});
      debugLog.push(`  [CMR] Clicked movements shortcut matching ${pattern}`);
      return true;
    }
  }
  return false;
}

/**
 * Hop 2 of CMR navigation: on the techbank-client "Mis Productos" overview, the
 * movements page is only reached by clicking the CMR product row. If the
 * movements tables are already present we do nothing.
 *
 * Waits for overview content, retries the row click with broader visible-text
 * matching, then tries movements-tab shortcuts before giving up.
 */
async function ensureCmrMovementsView(page: Page, debugLog: string[]): Promise<boolean> {
  if (await cmrTablesPresent(page)) {
    debugLog.push("  [CMR] Movements tables already present (skipping hop 2)");
    return true;
  }

  const overviewReady = await waitForCmrOverview(page, 15_000);
  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (overviewReady || looksLikeCmrOverview(bodyText || "")) {
    debugLog.push("  [CMR] Overview content detected");
  } else {
    debugLog.push("  [CMR] Overview content not detected yet — still trying hop 2");
  }

  for (let attempt = 1; attempt <= FALABELLA_CMR_HOP2_ATTEMPTS; attempt++) {
    if (await cmrTablesPresent(page)) {
      debugLog.push(`  [CMR] Movements tables present after attempt ${attempt - 1 || 1}`);
      return true;
    }

    // Playwright locator fallback (branded text) before evaluate click.
    const locatorRow = page
      .locator("a, button, tr, [role='row'], [role='link'], div")
      .filter({ hasText: /CMR\s*(Mastercard|Visa)|Tarjeta\s*CMR/i })
      .filter({ visible: true })
      .first();

    let clicked = false;
    if (await locatorRow.isVisible({ timeout: 8_000 }).catch(() => false)) {
      const label = (await locatorRow.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (!label || matchesCmrProductRowText(label) || /cmr/i.test(label)) {
        await locatorRow.scrollIntoViewIfNeeded().catch(() => {});
        clicked = await locatorRow.click().then(() => true, async () =>
          locatorRow.click({ force: true }).then(() => true, () => false),
        );
        if (clicked) debugLog.push(`  [CMR] Clicked locator row (attempt ${attempt}): "${label.slice(0, 80)}"`);
      }
    }

    if (!clicked) {
      clicked = await clickCmrProductRow(page, debugLog);
    }

    if (!clicked) {
      clicked = await clickCmrMovementsShortcut(page, debugLog);
    }

    if (!clicked) {
      debugLog.push(`  [CMR] Hop 2 attempt ${attempt}: no clickable CMR row/shortcut`);
      await delay(2000);
      continue;
    }

    await page.waitForLoadState("networkidle").catch(() => {});
    await delay(3000);
    await waitForCmrContent(page, 12_000);
    if (await cmrTablesPresent(page)) {
      debugLog.push("  [CMR] Clicked CMR product row → movements view");
      return true;
    }
    debugLog.push(`  [CMR] Hop 2 attempt ${attempt}: click landed but tables missing`);
  }

  debugLog.push("  [CMR] CMR product row not found on overview");
  return false;
}

async function extractCupos(page: Page, debugLog: string[]): Promise<Partial<CreditCardBalance> | null> {
  try {
    const cupoData = await page.evaluate(() => {
      const text = document.body?.innerText || "";
      const labelMatch = text.match(/(CMR\s+\w+(?:\s+\w+)?)\s*\n?\s*[•·*\s]+\s*(\d{4})/i);
      const label = labelMatch ? `${labelMatch[1]} ****${labelMatch[2]}` : "";
      const cupoMatch = text.match(/\$([\d.,]+)\s*\n?\s*Cupo de compras/i);
      const usadoMatch = text.match(/\$([\d.,]+)\s*\n?\s*Cupo utilizado/i);
      const disponibleMatch = text.match(/\$([\d.,]+)\s*\n?\s*Cupo disponible/i);
      return { label, cupo: cupoMatch?.[1], usado: usadoMatch?.[1], disponible: disponibleMatch?.[1] };
    });
    if (!cupoData.cupo && !cupoData.disponible) return null;
    const total = cupoData.cupo ? parseChileanAmount(cupoData.cupo) : 0;
    const used = cupoData.usado ? parseChileanAmount(cupoData.usado) : 0;
    const available = cupoData.disponible ? parseChileanAmount(cupoData.disponible) : 0;
    debugLog.push(`  CMR cupos: total=$${total}, used=$${used}, available=$${available}`);
    return { label: cupoData.label || "CMR", national: { total, used, available } };
  } catch {
    return null;
  }
}

async function extractUnbilledPeriodInfo(page: Page): Promise<{ nextBillingDate?: string; nextDueDate?: string; periodExpenses?: number }> {
  return page.evaluate((host: string) => {
    const shadowEl = document.querySelector(host) as Element & { shadowRoot?: ShadowRoot };
    const topRoot = shadowEl?.shadowRoot || document;

    function collectAllRoots(root: ShadowRoot | Element): Array<ShadowRoot | Element> {
      const found: Array<ShadowRoot | Element> = [root];
      for (const el of Array.from((root as Element).querySelectorAll("*"))) {
        const sr = (el as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
        if (sr) found.push(...collectAllRoots(sr));
      }
      return found;
    }

    function extractFromSameDiv(root: ShadowRoot | Element, label: string): string | undefined {
      for (const div of Array.from((root as Element).querySelectorAll("div"))) {
        const text = div.textContent?.trim() || "";
        if (text.toLowerCase().startsWith(label.toLowerCase())) {
          const rest = text.slice(label.length).trim();
          if (rest) return rest;
        }
      }
      return undefined;
    }

    function parseAmount(text?: string): number | undefined {
      if (!text) return undefined;
      const m = text.match(/\$([\d.,]+)/);
      if (!m) return undefined;
      return parseInt(m[1].replace(/\./g, "").replace(",", ""), 10) || undefined;
    }

    function extractDate(text?: string): string | undefined {
      if (!text) return undefined;
      const m = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);
      return m ? m[1] : undefined;
    }

    let billingRaw: string | undefined;
    let dueRaw: string | undefined;
    let expensesRaw: string | undefined;

    for (const root of collectAllRoots(topRoot)) {
      if (!billingRaw) billingRaw = extractFromSameDiv(root, "Próxima facturación");
      if (!dueRaw) dueRaw = extractFromSameDiv(root, "Próximo vencimiento");
      if (!expensesRaw) expensesRaw = extractFromSameDiv(root, "Gastos del periodo");
    }

    return {
      nextBillingDate: extractDate(billingRaw),
      nextDueDate: extractDate(dueRaw),
      periodExpenses: parseAmount(expensesRaw),
    };
  }, "credit-card-movements");
}

async function extractBilledStatementInfo(page: Page): Promise<{ billingDate?: string; billedAmount?: number; dueDate?: string; minimumPayment?: number }> {
  return page.evaluate((host: string) => {
    const shadowEl = document.querySelector(host) as Element & { shadowRoot?: ShadowRoot };
    const topRoot = shadowEl?.shadowRoot || document;

    function collectAllRoots(root: ShadowRoot | Element): Array<ShadowRoot | Element> {
      const found: Array<ShadowRoot | Element> = [root];
      for (const el of Array.from((root as Element).querySelectorAll("*"))) {
        const sr = (el as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
        if (sr) found.push(...collectAllRoots(sr));
      }
      return found;
    }

    function findNextSiblingValue(root: ShadowRoot | Element, labelText: string): string | undefined {
      const divs = Array.from((root as Element).querySelectorAll<HTMLElement>("div"));
      for (let i = 0; i < divs.length - 1; i++) {
        if ((divs[i].textContent?.trim() || "").toLowerCase() === labelText.toLowerCase()) {
          const val = divs[i + 1]?.textContent?.trim() || "";
          if (val) return val;
        }
      }
      return undefined;
    }

    function parseAmount(text?: string): number | undefined {
      if (!text) return undefined;
      const m = text.match(/\$([\d.,]+)/);
      if (!m) return undefined;
      return parseInt(m[1].replace(/\./g, "").replace(",", ""), 10) || undefined;
    }

    function extractDate(text?: string): string | undefined {
      if (!text) return undefined;
      const m = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);
      return m ? m[1] : undefined;
    }

    let billingDate: string | undefined;
    let billedAmount: number | undefined;
    let dueDate: string | undefined;
    let minimumPayment: number | undefined;

    for (const root of collectAllRoots(topRoot)) {
      if (!billingDate) billingDate = extractDate(findNextSiblingValue(root, "Fecha de facturación"));
      if (!billedAmount) billedAmount = parseAmount(findNextSiblingValue(root, "Monto facturado"));
      if (!dueDate) dueDate = extractDate(findNextSiblingValue(root, "Fecha de vencimiento"));
      if (!minimumPayment) minimumPayment = parseAmount(findNextSiblingValue(root, "Pago minimo"));
    }

    return { billingDate, billedAmount, dueDate, minimumPayment };
  }, "credit-card-movements");
}

async function clickCmrTab(page: Page, debugLog: string[]): Promise<boolean> {
  const result = await page.evaluate(({ host, radioId }: { host: string; radioId: string }) => {
    const shadowEl = document.querySelector(host) as Element & { shadowRoot?: ShadowRoot };
    const roots: Array<Document | ShadowRoot> = [];
    if (shadowEl?.shadowRoot) roots.push(shadowEl.shadowRoot);
    roots.push(document);

    // Try well-known radio id first
    for (const root of roots) {
      const radio = root.querySelector(`#${radioId}`) as HTMLInputElement | null;
      if (radio) {
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
        radio.click();
        const label = root.querySelector(`label[for="${radio.id}"]`) as HTMLElement | null
          ?? (radio.closest("label") as HTMLElement | null);
        if (label) label.click();
        return `radio#${radio.id}`;
      }
    }

    // Fallback: find label containing "facturado"
    for (const root of roots) {
      for (const label of Array.from(root.querySelectorAll<HTMLLabelElement>("label"))) {
        if (!label.innerText?.trim().toLowerCase().includes("facturado")) continue;
        const forId = label.getAttribute("for");
        const radio = forId
          ? (root.querySelector(`#${forId}`) as HTMLInputElement | null)
          : (label.querySelector("input[type='radio']") as HTMLInputElement | null);
        if (radio) {
          radio.checked = true;
          radio.dispatchEvent(new Event("change", { bubbles: true }));
          radio.click();
        }
        label.click();
        return `label: "${label.innerText.trim()}"`;
      }
    }
    return null;
  }, { host: "credit-card-movements", radioId: "invoicedMovements" });

  if (result) debugLog.push(`  CMR: Clicked facturados tab via ${result}`);
  return result !== null;
}

async function paginateCmrMovements(page: Page, source: MovementSource, debugLog: string[]): Promise<BankMovement[]> {
  const all: BankMovement[] = [];
  const host = "credit-card-movements";

  for (let i = 0; i < MAX_PAGES; i++) {
    // Extract + click next in a single evaluate
    const result: { rows: BankMovement[]; firstRow: string; clicked: boolean } = await page.evaluate(
      ({ host: h, src, isBilled }: { host: string; src: string; isBilled: boolean }) => {
        const shadowEl = document.querySelector(h) as Element & { shadowRoot?: ShadowRoot };
        const topRoot: ShadowRoot | Document = shadowEl?.shadowRoot || document;

        // Include the top root itself (document or shadow root) so light-DOM
        // tables on the techbank-client app are collected, plus any nested
        // shadow roots from the legacy web component.
        function collectAll(root: ShadowRoot | Element | Document): Array<ShadowRoot | Element | Document> {
          const found: Array<ShadowRoot | Element | Document> = [root];
          for (const el of Array.from((root as ParentNode).querySelectorAll("*"))) {
            const sr = (el as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
            if (sr) found.push(...collectAll(sr));
          }
          return found;
        }
        const roots = collectAll(topRoot);

        // Extract movements from visible tables
        const allTables: HTMLTableElement[] = roots.flatMap(
          r => Array.from((r as Element).querySelectorAll<HTMLTableElement>("table")),
        );
        function isVisible(t: HTMLTableElement): boolean {
          const r = t.getBoundingClientRect();
          return r.width > 0 || r.height > 0;
        }

        const rows: BankMovement[] = [];
        const tablesToUse = isBilled
          ? allTables.filter(t => {
              if (!isVisible(t)) return false;
              const hdr = (t.querySelector("thead, tr:first-child") as HTMLElement | null)?.innerText?.toLowerCase() ?? "";
              return hdr.includes("fecha de compra") || hdr.includes("monto total") || hdr.includes("cuota a pagar");
            })
          : allTables.filter(t => isVisible(t));

        const finalTables = tablesToUse.length > 0
          ? tablesToUse
          : allTables.filter(t => isVisible(t) && !t.closest("app-last-movements"));

        for (const table of finalTables) {
          for (const row of Array.from(table.querySelectorAll("tbody tr"))) {
            const cells = row.querySelectorAll("td");
            if (cells.length < 4) continue;
            const texts = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim() || "");
            const dateMatch = texts[0]?.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})/);
            const pendingImg = row.querySelector("td:first-child img[alt*='pendiente'], td:first-child .td-time-img");
            if (!dateMatch && !pendingImg && texts[0] !== "") continue;
            const date = dateMatch ? dateMatch[1].replace(/\//g, "-") : "pendiente";
            const description = texts[1] || "";
            const totalText = texts[3] || "";
            const cuotaText = texts[5] || "";
            const montoText = cuotaText || totalText;
            const isNeg = montoText.includes("-$");
            const amountMatch = montoText.match(/\$\s*([\d.,]+)/);
            let amount = 0;
            if (amountMatch) {
              const value = parseInt(amountMatch[1].replace(/\./g, "").replace(",", "."), 10) || 0;
              amount = isNeg ? value : -value;
            }
            const totalAmountMatch = totalText.match(/\$\s*([\d.,]+)/);
            const totalAmount = totalAmountMatch
              ? parseInt(totalAmountMatch[1].replace(/\./g, "").replace(",", "."), 10) || undefined
              : undefined;
            if (description && amount !== 0) {
              rows.push({
                date, description, amount, balance: 0,
                source: src as MovementSource,
                owner: (texts[2] || undefined) as any,
                installments: texts[4] || undefined,
                totalAmount,
              });
            }
          }
        }

        // First row signature for change detection.
        // For billed movements, prefer the "fecha de compra" table — "pendientes de
        // confirmación" rows don't change across pages and cause false negatives.
        let firstRow = "";
        if (isBilled) {
          outer: for (const r of roots) {
            for (const tbl of Array.from((r as Element).querySelectorAll<HTMLTableElement>("table"))) {
              const hdr = (tbl.querySelector("thead, tr:first-child") as HTMLElement | null)?.innerText?.toLowerCase() ?? "";
              if (!hdr.includes("fecha de compra")) continue;
              const cells = tbl.querySelectorAll("tbody tr:first-child td");
              if (cells.length > 0) {
                firstRow = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim()).join("|");
                break outer;
              }
            }
          }
        }
        if (!firstRow) {
          for (const r of roots) {
            const cells = (r as Element).querySelectorAll("table tbody tr:first-child td");
            if (cells.length > 0) {
              firstRow = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim()).join("|");
              break;
            }
          }
        }

        // Click next button
        let clicked = false;
        for (const root of roots) {
          if (clicked) break;
          for (const btn of Array.from((root as Element).querySelectorAll<HTMLButtonElement>(".btn-pagination, button"))) {
            if (btn.disabled) continue;
            const img = btn.querySelector("img");
            const imgAlt = (img?.getAttribute("alt") || "").toLowerCase();
            const imgSrc = img?.getAttribute("src") || "";
            const label = (btn.getAttribute("aria-label") || btn.innerText || "").toLowerCase();
            const isNext =
              imgAlt.includes("avanzar") || imgAlt.includes("siguiente") || imgAlt.includes("next") ||
              imgSrc.includes("right-arrow") || imgSrc.includes("arrow-right") || imgSrc.includes("next") ||
              label.includes("siguiente") || label.includes("next") || label.includes("avanzar");
            if (isNext) { btn.click(); clicked = true; break; }
          }
        }

        return { rows, firstRow, clicked };
      },
      { host, src: source, isBilled: source === MOVEMENT_SOURCE.credit_card_billed },
    );

    debugLog.push(`  [CMR pag] page ${i + 1}: ${result.rows.length} rows`);
    all.push(...result.rows);

    if (!result.clicked) break;

    // Wait for content to change — use the same "fecha de compra" preference as above
    const prevRow = result.firstRow;
    const isBilled = source === MOVEMENT_SOURCE.credit_card_billed;
    const changed = await page.waitForFunction(
      ({ host: h, prev, billed }: { host: string; prev: string; billed: boolean }) => {
        const el = document.querySelector(h) as Element & { shadowRoot?: ShadowRoot };
        const topRoot: ShadowRoot | Document = el?.shadowRoot || document;
        function collectAll(root: ShadowRoot | Element | Document): Array<ShadowRoot | Element | Document> {
          const found: Array<ShadowRoot | Element | Document> = [root];
          for (const child of Array.from((root as ParentNode).querySelectorAll("*"))) {
            const sr = (child as Element & { shadowRoot?: ShadowRoot }).shadowRoot;
            if (sr) found.push(...collectAll(sr));
          }
          return found;
        }
        const roots = collectAll(topRoot);
        // Prefer "fecha de compra" table for billed to avoid false negatives
        if (billed) {
          for (const r of roots) {
            for (const tbl of Array.from((r as Element).querySelectorAll<HTMLTableElement>("table"))) {
              const hdr = (tbl.querySelector("thead, tr:first-child") as HTMLElement | null)?.innerText?.toLowerCase() ?? "";
              if (!hdr.includes("fecha de compra")) continue;
              const cells = tbl.querySelectorAll("tbody tr:first-child td");
              if (cells.length > 0) {
                const sig = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim()).join("|");
                return sig !== prev && sig !== "";
              }
            }
          }
        }
        // Fallback: any table's first row
        for (const root of roots) {
          const cells = (root as Element).querySelectorAll("table tbody tr:first-child td");
          if (cells.length > 0) {
            const sig = Array.from(cells).map(c => (c as HTMLElement).innerText?.trim()).join("|");
            return sig !== prev && sig !== "";
          }
        }
        return false;
      },
      { host, prev: prevRow, billed: isBilled },
      { timeout: 15000 },
    ).then(() => true, () => false);

    if (!changed) break;
    await delay(300);
  }

  return deduplicateMovements(
    all.map(m => ({
      ...m,
      date: normalizeDate(m.date),
      owner: normalizeOwner(m.owner),
      installments: normalizeInstallments(m.installments),
    })),
  );
}

// ─── Main scrape function ────────────────────────────────────────

/**
 * Return to the authenticated www dashboard by URL (never history.back).
 * Reloads once if product cards are still missing after the first navigation.
 */
async function recoverFalabellaDashboard(
  page: Page,
  dashboardUrl: string,
  debugLog: string[],
  retryLogin?: boolean,
): Promise<void> {
  const go = async (reason: string) => {
    debugLog.push(`  Dashboard recovery: ${reason} → ${dashboardUrl}`);
    await page.goto(dashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForLoadState("networkidle").catch(() => {});
    await delay(2000);
    try {
      const closeBtn = page.getByRole("button", { name: "cerrar", exact: true });
      if (await closeBtn.isVisible({ timeout: 2000 }).catch(() => false)) await closeBtn.click();
    } catch { /* no popup */ }
    await dismissOverlays(page, debugLog);
  };

  await go("goto");
  if (retryLogin === false) return;

  const anyVisible = await anyDashboardCard(page).isVisible({ timeout: 5000 }).catch(() => false);
  if (!anyVisible) {
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForLoadState("networkidle").catch(() => {});
    await delay(3000);
    await dismissOverlays(page, debugLog);
    debugLog.push("  Dashboard recovery: reloaded after empty product strip");
  }
}

async function logout(page: Page): Promise<void> {
  try {
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("a, button, span"))) {
        const text = (el as HTMLElement).innerText?.trim().toLowerCase();
        if (text === "cerrar sesión" || text === "cerrar sesion" || text === "salir") {
          (el as HTMLElement).click();
          return;
        }
      }
    });
    await delay(2000);
  } catch { /* best effort */ }
}

async function scrapeFalabella(options: ScraperOptions): Promise<ScrapeResult> {
  const { rut, password, saveScreenshots: doScreenshots = false, owner = "B", retryLogin } = options;
  const progress = options.onProgress || (() => {});
  const bank = "falabella";

  if (!rut || !password) {
    return { success: false, bank, accounts: [], error: "Debes proveer RUT y clave." };
  }

  let browser: Browser | undefined;
  let debugLog: string[] = [];

  try {
    const session = await launchPlaywright(options);
    browser = session.browser;
    debugLog = session.debugLog;
    const { page } = session;

    // Login
    const loginResult = await login(page, { rut, password, debugLog, doScreenshots, progress, retryLogin });
    if (!loginResult.success) {
      await saveFailureArtifacts(page, { bank, label: "login", debugLog });
      if (loginResult.error === FALABELLA_NO_RETRY_ERROR) await logout(page);
      return {
        success: false,
        bank,
        accounts: [],
        error: loginResult.error,
        screenshot: loginResult.screenshot,
        debug: debugLog.join("\n"),
      };
    }

    const dashboardFailure = async (
      error = FALABELLA_NO_RETRY_ERROR,
      label = "dashboard",
    ): Promise<ScrapeResult> => {
      await saveFailureArtifacts(page, { bank, label, debugLog });
      const screenshot = await page.screenshot().then((b) => b.toString("base64")).catch(() => undefined);
      await logout(page);
      return {
        success: false,
        bank,
        accounts: [],
        error,
        screenshot,
        debug: debugLog.join("\n"),
      };
    };

    /** Capture the authenticated www dashboard URL before leaving for products. */
    const dashboardUrl = page.url();
    await screenshotIfEnabled(page, "04-post-login", doScreenshots, debugLog);

    // Dismiss modal before any product navigation.
    await dismissOverlays(page, debugLog);

    // Phase 1: Cuenta Corriente while the post-login dashboard is fresh.
    // Cloud runs were losing cuenta entirely when CMR hop-2 failed first and
    // the dashboard failed to re-render Cuenta Corriente afterward.
    debugLog.push("  Phase 1: Cuenta Corriente (fresh dashboard)...");
    progress("Buscando cartola de cuenta...");
    const accountPhase = await ensureDashboardProducts(page, debugLog, {
      requirePattern: /Cuenta Corriente|cuenta corriente/i,
      label: "Cuenta Corriente card",
      retryLogin,
    });
    if (accountPhase !== "ready" && await isLoginIncomplete(page)) {
      debugLog.push("  Still on the public site after login");
      return await dashboardFailure(FALABELLA_LOGIN_INCOMPLETE_ERROR, "login-incomplete");
    }
    if (retryLogin === false && accountPhase === "bank-error") {
      return await dashboardFailure(FALABELLA_NO_RETRY_ERROR, "cuenta-dashboard");
    }

    const { movements: accountMovements, balance } = await scrapeAccountMovements(
      page,
      debugLog,
      doScreenshots,
      progress,
    );

    // Phase 2: CMR — return to the dashboard by URL (not history.back).
    debugLog.push("  Navigating to dashboard URL for CMR...");
    progress("Navegando a tarjeta de crédito...");
    await recoverFalabellaDashboard(page, dashboardUrl, debugLog, retryLogin);

    const cmrPhase = await ensureDashboardProducts(page, debugLog, {
      requirePattern: /CMR/i,
      label: "CMR card",
      retryLogin,
    });
    if (retryLogin === false && cmrPhase === "bank-error") {
      // Keep cuenta results — do not wipe a successful account scrape.
      debugLog.push("  CMR dashboard bank-error with retryLogin: false — returning cuenta only");
    }

    let creditCard: CreditCardBalance = { label: "CMR" };
    if (cmrPhase === "ready" || cmrPhase === "product-absent") {
      // product-absent: scrapeCreditCard will log and return empty CMR.
      const cmrResult = await scrapeCreditCard(page, debugLog, doScreenshots, progress, owner, retryLogin);
      creditCard = cmrResult.creditCard;
      if (retryLogin === false && cmrResult.dashboard === "bank-error" && accountMovements.length === 0) {
        return await dashboardFailure(FALABELLA_NO_RETRY_ERROR, "cmr-dashboard");
      }
    } else if (accountMovements.length === 0) {
      return await dashboardFailure(
        retryLogin === false ? FALABELLA_NO_RETRY_ERROR : "Banco Falabella no mostró productos CMR tras volver al dashboard.",
        "cmr-dashboard",
      );
    } else {
      debugLog.push("  CMR dashboard not ready — keeping cuenta movements");
      await saveFailureArtifacts(page, { bank, label: "cmr-dashboard-miss", debugLog });
    }

    const cmrCount = creditCard.movements?.length ?? 0;
    const totalMov = accountMovements.length + cmrCount;
    debugLog.push(`12. Total: ${accountMovements.length} account + ${cmrCount} TC = ${totalMov}`);
    progress(`Listo — ${totalMov} movimientos totales`);

    if (isEmptyFalabellaScrape({ accountMovements: accountMovements.length, cmrMovements: cmrCount })) {
      debugLog.push("  Fail-closed: login OK but 0 movements from cuenta and CMR");
      return await dashboardFailure(FALABELLA_EMPTY_SCRAPE_ERROR, "empty-scrape");
    }

    await screenshotIfEnabled(page, "08-final", doScreenshots, debugLog);
    const ss = doScreenshots ? (await page.screenshot({ fullPage: true })).toString("base64") : undefined;

    await logout(page);

    return {
      success: true,
      bank,
      accounts: [{ balance, movements: deduplicateMovements(accountMovements) }],
      creditCards: [creditCard],
      screenshot: ss,
      debug: debugLog.join("\n"),
    };
  } catch (error) {
    return {
      success: false,
      bank,
      accounts: [],
      error: `Error del scraper: ${error instanceof Error ? error.message : String(error)}`,
      debug: debugLog.join("\n") || undefined,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ─── Export ──────────────────────────────────────────────────────

const falabella: BankScraper = {
  id: "falabella",
  name: "Banco Falabella",
  url: BANK_URL,
  scrape: scrapeFalabella,
};

export default falabella;
