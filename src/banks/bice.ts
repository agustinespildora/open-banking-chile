import type { ElementHandle, HTTPResponse, Page } from "puppeteer-core";
import type { BankMovement, BankScraper, ScrapeResult, ScraperOptions, CreditCardBalance, MovementSource } from "../types.js";
import { MOVEMENT_SOURCE } from "../types.js";
import { saveFailureArtifacts } from "../debug-artifacts.js";
import {
  MAX_LOGIN_NETWORK_LINES,
  describeLoginResponse,
  isLoggableLoginResponse,
  redactLoginText,
} from "../login-network.js";
import { closePopups, delay, parseChileanAmount, normalizeDate, deduplicateMovements } from "../utils.js";
import { runScraper } from "../infrastructure/scraper-runner.js";
import type { BrowserSession } from "../infrastructure/browser.js";

// ─── BICE-specific constants ─────────────────────────────────────

const BANK_URL = "https://banco.bice.cl/personas";
/** Where the homepage's Ingresar → Personas link sends you (`redirectAB()`). */
export const BICE_PERSONAS_LOGIN_URL = "https://ingreso.bice.cl/personas/";
const LOGIN_HOST_RE = /(^|\.)(login|auth)\.bice\.cl$/;

/** Per-attempt wait for `app-transaction-row` on movimientos-tc. */
export const BICE_TC_ROW_TIMEOUT_MS = 20_000;
/** How many times to wait/reload before giving up on TC rows. */
export const BICE_TC_ROW_ATTEMPTS = 4;
/**
 * Billed statements to open when `BICE_MONTHS` is unset. The unbilled tab is
 * often an empty state ("Aún no tienes movimientos en este periodo") while
 * the previous statements hold the card rows.
 */
export const BICE_TC_BILLED_PERIODS_MIN = 3;

/** How long to stay on a Cloudflare "Just a moment..." interstitial. */
export const BICE_CF_CLEAR_TIMEOUT_MS = 45_000;
/** Reload the challenge once after this long if the title has not changed. */
export const BICE_CF_RELOAD_AFTER_MS = 12_000;

const CLOUDFLARE_TITLE_RE =
  /just a moment|un momento|checking your browser|verifique que usted|cf-browser-verification|attention required/i;

export const BICE_EMPTY_SCRAPE_ERROR =
  "Banco BICE: login OK pero no se extrajo ningún movimiento de cuenta ni tarjeta.";

/** Fail closed when login worked but every product stayed empty. */
export function isEmptyBiceScrape(input: { accountMovements: number; tcMovements: number }): boolean {
  return input.accountMovements <= 0 && input.tcMovements <= 0;
}

/** How many billed TC periods to open. `BICE_MONTHS` can only raise the minimum. */
export function billedPeriodsToRead(configuredMonths: number): number {
  const configured = Math.min(Math.max(Math.trunc(configuredMonths) || 0, 0), 11);
  return Math.max(configured, BICE_TC_BILLED_PERIODS_MIN);
}

/**
 * Decide the next TC-row wait step. A transaction skeleton on the first attempt
 * still gets one more wait. A skeleton that is still there after that is stuck,
 * so reload. A settled empty state (the bank's own "sin movimientos" panel) is
 * not a skeleton — the menu chrome keeps a `skeleton` class after the list loads.
 */
export function nextTcRowWaitAction(input: {
  attempt: number;
  maxAttempts: number;
  rowsFound: boolean;
  skeletonVisible: boolean;
  settledEmpty?: boolean;
}): "done" | "empty" | "wait-more" | "reload" | "give-up" {
  if (input.rowsFound) return "done";
  // The previous tab's empty state stays in the DOM for a moment after a click.
  if (input.settledEmpty) return input.attempt < 1 ? "wait-more" : "empty";
  if (input.attempt >= input.maxAttempts) return "give-up";
  if (input.skeletonVisible && input.attempt <= 1) return "wait-more";
  return "reload";
}

/** Cloudflare interstitial titles served on banco.bice.cl and login.bice.cl. */
export function isCloudflareInterstitial(title: string): boolean {
  return CLOUDFLARE_TITLE_RE.test(title.trim());
}

const CLOUDFLARE_BODY_RE =
  /verificar que eres una persona|verify you are human|just a moment|un momento|checking your browser/i;

/** Title or the managed-challenge copy ("Para continuar, necesitamos verificar…"). */
export function isCloudflareChallengeText(title: string, body = ""): boolean {
  return isCloudflareInterstitial(title) || CLOUDFLARE_BODY_RE.test(body);
}

/**
 * While a Cloudflare challenge title is up: wait, reload once, then give up.
 * A cleared title is done even if the elapsed time is still inside the budget.
 */
export function nextCloudflareAction(input: {
  elapsedMs: number;
  challenged: boolean;
  reloaded: boolean;
  timeoutMs?: number;
  reloadAfterMs?: number;
}): "done" | "wait" | "reload" | "give-up" {
  const timeoutMs = input.timeoutMs ?? BICE_CF_CLEAR_TIMEOUT_MS;
  const reloadAfterMs = input.reloadAfterMs ?? BICE_CF_RELOAD_AFTER_MS;
  if (!input.challenged) return "done";
  if (input.elapsedMs >= timeoutMs) return "give-up";
  if (!input.reloaded && input.elapsedMs >= reloadAfterMs) return "reload";
  return "wait";
}

// ─── BICE-specific helpers ───────────────────────────────────────

/** Host, path and title of a page for the debug log; query strings are dropped. */
export function describePage(url: string, title: string): string {
  let where = url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname) where = `${parsed.hostname}${parsed.pathname}`;
  } catch { /* keep raw */ }
  const shortTitle = title.trim().replace(/\s+/g, " ").slice(0, 80);
  return `${where} "${shortTitle}"`;
}

export function isLoginUrl(url: string): boolean {
  try {
    return LOGIN_HOST_RE.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** What the login page shows when the submit left us on the login host. */
export type BiceLoginStall = {
  errorTexts: string[];
  turnstile: boolean;
  /** Null when the page has no `cf-turnstile-response` field. */
  turnstileToken: boolean | null;
  usernameFilled: boolean | null;
  loginFormVisible: boolean;
};

const yesNo = (value: boolean | null) => (value === null ? "n/a" : value ? "yes" : "no");

export function describeBiceLoginStall(state: BiceLoginStall): string {
  const errors = state.errorTexts.length
    ? state.errorTexts.map((text) => `"${redactLoginText(text).slice(0, 160)}"`).join(" | ")
    : "none";
  return (
    `  Still on the login host: error text ${errors}; login form ${yesNo(state.loginFormVisible)}; ` +
    `username filled ${yesNo(state.usernameFilled)}; Turnstile ${yesNo(state.turnstile)}` +
    (state.turnstile ? `, token ${yesNo(state.turnstileToken)}` : "")
  );
}

export const BICE_LOGIN_NO_MESSAGE_ERROR =
  "Error de login: el banco no mostró un mensaje y la página sigue en el login";

/**
 * The bank's own message when it shows one. Without one the cause is unknown
 * (a Turnstile challenge on the form, a slow redirect, a rejected clave), so
 * the error must not claim invalid credentials.
 */
export function biceLoginStallError(errorTexts: string[]): string {
  const message = errorTexts.find((text) => text.trim().length > 0);
  return message ? `Error de login: ${redactLoginText(message.trim())}` : BICE_LOGIN_NO_MESSAGE_ERROR;
}

async function pageTitle(page: Page): Promise<string> {
  return page.title().catch(() => "");
}

async function pageLooksChallenged(page: Page): Promise<boolean> {
  const title = await pageTitle(page);
  const body = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 800))
    .catch(() => "");
  return isCloudflareChallengeText(title, body);
}

/**
 * Stay on a Cloudflare interstitial until the title changes. Reload once if it
 * is still the challenge after `BICE_CF_RELOAD_AFTER_MS`, and click a Turnstile
 * checkbox once if the widget is on the page. Returns false when the budget
 * runs out with the challenge still up.
 */
async function awaitChallengeClear(page: Page, debugLog: string[], label: string): Promise<boolean> {
  const started = Date.now();
  let reloaded = false;
  let nudged = false;
  while (true) {
    const title = await pageTitle(page);
    const action = nextCloudflareAction({
      elapsedMs: Date.now() - started,
      challenged: await pageLooksChallenged(page),
      reloaded,
    });
    if (action === "done") {
      if (Date.now() - started > 1500) {
        debugLog.push(`  Cloudflare cleared on ${label} (${describePage(page.url(), title)})`);
      }
      return true;
    }
    if (action === "give-up") {
      debugLog.push(`  Cloudflare still up on ${label} (${describePage(page.url(), title)})`);
      return false;
    }
    if (action === "reload") {
      reloaded = true;
      nudged = false;
      debugLog.push(`  Cloudflare still up on ${label}; reloading once`);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await delay(1500);
      continue;
    }
    if (!nudged && Date.now() - started >= 5000) {
      nudged = true;
      if (await nudgeCloudflare(page)) debugLog.push(`  Cloudflare checkbox nudged on ${label}`);
    }
    await delay(1000);
  }
}

/** Click a visible Turnstile / legacy challenge checkbox. No-op when absent. */
async function nudgeCloudflare(page: Page): Promise<boolean> {
  const handle = await page.$(
    'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[title*="Cloudflare" i], iframe[title*="challenge" i]',
  );
  if (handle) {
    const box = await handle.boundingBox();
    if (box && box.width > 40 && box.height > 20) {
      await page.mouse.click(box.x + Math.min(28, box.width / 4), box.y + box.height / 2).catch(() => {});
      return true;
    }
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const checkbox = await frame.$('input[type="checkbox"]').catch(() => null);
    if (!checkbox) continue;
    await checkbox.click().catch(() => {});
    return true;
  }
  const legacy = await page.$("#challenge-stage input[type='checkbox']");
  if (!legacy) return false;
  await legacy.click().catch(() => {});
  return true;
}

/**
 * Poll open pages until `#username` is on a page whose title is not the
 * Cloudflare interstitial. A login host that is still "Just a moment..." does
 * not count. Reloads that challenged page once.
 */
async function findLoginFormPage(browser: { pages(): Promise<Page[]> }, debugLog: string[]): Promise<Page | null> {
  const started = Date.now();
  const budget = BICE_CF_CLEAR_TIMEOUT_MS + 15_000;
  let reloaded = false;
  while (Date.now() - started < budget) {
    const pages = await browser.pages();
    for (const candidate of pages) {
      const title = await pageTitle(candidate);
      const url = candidate.url();
      if (isCloudflareInterstitial(title)) {
        const action = nextCloudflareAction({
          elapsedMs: Date.now() - started,
          challenged: true,
          reloaded,
        });
        if (action === "reload") {
          reloaded = true;
          debugLog.push(`  Cloudflare still up (${describePage(url, title)}); reloading once`);
          await candidate.reload({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
          if (await nudgeCloudflare(candidate)) debugLog.push("  Cloudflare checkbox nudged on login host");
        }
        continue;
      }
      if (!isLoginUrl(url)) continue;
      const username = await candidate.$("#username").catch(() => null);
      if (username) return candidate;
    }
    await delay(1000);
  }
  return null;
}

async function openPersonasFromDropdown(
  page: Page,
  loginDropdown: ElementHandle<Element>,
  debugLog: string[],
): Promise<ElementHandle<Element> | null> {
  try {
    await loginDropdown.click();
    await delay(1500);
    try { await page.waitForSelector(".dropdown-menu.show", { timeout: 5000 }); } catch { await loginDropdown.click(); await delay(2000); }
    return await page.$('a[data-click="Personas"]');
  } catch (err) {
    debugLog.push(`  Login dropdown failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    return null;
  }
}

async function login(
  page: Page,
  rut: string,
  password: string,
  debugLog: string[],
  doSave: (page: Page, name: string) => Promise<void>,
): Promise<{ success: boolean; error?: string; screenshot?: string; activePage?: Page }> {
  debugLog.push("1. Navigating to bank homepage...");
  // domcontentloaded, not networkidle: the Cloudflare interstitial often never
  // goes idle, and navigating away before it clears drops cf_clearance.
  await page.goto(BANK_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  const homeTitle = await pageTitle(page);
  if (isCloudflareInterstitial(homeTitle)) {
    debugLog.push(`  Homepage is a Cloudflare challenge (${describePage(page.url(), homeTitle)})`);
    await awaitChallengeClear(page, debugLog, "homepage");
  } else {
    await delay(2000);
  }
  await doSave(page, "01-homepage");

  debugLog.push("2. Opening login dropdown...");
  let loginDropdown = await page.$("#login-dropdown");
  if (!loginDropdown && !isCloudflareInterstitial(await pageTitle(page))) {
    try {
      await page.waitForSelector("#login-dropdown", { timeout: 10000 });
      loginDropdown = await page.$("#login-dropdown");
    } catch { /* menu never rendered; fall through to ingreso */ }
  }
  const personasLink = loginDropdown ? await openPersonasFromDropdown(page, loginDropdown, debugLog) : null;

  if (personasLink) {
    debugLog.push("3. Clicking 'Personas'...");
    await personasLink.click();
  } else {
    const title = await pageTitle(page);
    debugLog.push(`  Homepage login menu not available (${describePage(page.url(), title)})`);
    debugLog.push(`3. Going straight to ${BICE_PERSONAS_LOGIN_URL}...`);
    await page.goto(BICE_PERSONAS_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    if (isCloudflareInterstitial(await pageTitle(page))) {
      debugLog.push(`  Login entry is a Cloudflare challenge (${describePage(page.url(), await pageTitle(page))})`);
      await awaitChallengeClear(page, debugLog, "ingreso");
    }
  }

  // Multi-redirect: banco.bice.cl → portalpersonas → login.bice.cl (antes auth.bice.cl).
  // Reaching login.bice.cl is not enough: that host also serves "Just a moment...".
  debugLog.push("4. Waiting for login form...");
  const loginPage = await findLoginFormPage(page.browser(), debugLog);
  if (!loginPage) {
    const title = await pageTitle(page);
    debugLog.push(`  Login form not found on ${describePage(page.url(), title)}`);
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, error: "No se cargó la página de login (timeout)", screenshot: ss as string };
  }
  try {
    await loginPage.waitForSelector("#username", { timeout: 15000 });
  } catch {
    const title = await pageTitle(loginPage);
    debugLog.push(`  Login form not found on ${describePage(loginPage.url(), title)}`);
    const ss = await loginPage.screenshot({ encoding: "base64" });
    return { success: false, error: "No se cargó la página de login (timeout)", screenshot: ss as string };
  }
  await doSave(loginPage, "02-login-form");

  debugLog.push("5. Filling RUT...");
  const rutField = await loginPage.$("#username");
  if (!rutField) {
    const ss = await loginPage.screenshot({ encoding: "base64" });
    return { success: false, error: "No se encontró campo de RUT (#username)", screenshot: ss as string };
  }
  await rutField.click();
  await rutField.type(rut.replace(/[.\-]/g, ""), { delay: 50 });

  debugLog.push("6. Filling password...");
  const passField = await loginPage.$("#password");
  if (!passField) {
    const ss = await loginPage.screenshot({ encoding: "base64" });
    return { success: false, error: "No se encontró campo de clave (#password)", screenshot: ss as string };
  }
  await passField.click();
  await passField.type(password, { delay: 50 });
  await delay(500);

  debugLog.push("7. Submitting login...");
  await doSave(loginPage, "03-pre-submit");
  let networkLines = 0;
  const onLoginNetwork = (res: HTTPResponse) => {
    const request = res.request();
    let host = "";
    try { host = new URL(res.url()).hostname; } catch { return; }
    if (
      !LOGIN_HOST_RE.test(host) ||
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
  loginPage.on("response", onLoginNetwork);
  const submittedAt = Date.now();
  const submitBtn = await loginPage.$("#kc-login");
  if (submitBtn) await submitBtn.click();
  else await loginPage.keyboard.press("Enter");

  let navigation = "navigated";
  try {
    await loginPage.waitForNavigation({ timeout: 20000 });
  } catch {
    navigation = "no navigation within 20s";
  }
  await delay(2000);
  loginPage.off("response", onLoginNetwork);
  debugLog.push(
    `  Login submit: ${navigation} after ${((Date.now() - submittedAt) / 1000).toFixed(1)}s, ` +
      `${networkLines} login response(s), now on ${describePage(loginPage.url(), await pageTitle(loginPage))}`,
  );
  await doSave(loginPage, "04-after-login");

  // Leaving login.bice.cl is not the portal. The next hop is often the
  // "Verify you are human" challenge on portalpersonas, and the account
  // link does not exist until that clears.
  if (await pageLooksChallenged(loginPage)) {
    const title = await pageTitle(loginPage);
    debugLog.push(`  Post-login page is a Cloudflare challenge (${describePage(loginPage.url(), title)})`);
    const cleared = await awaitChallengeClear(loginPage, debugLog, "post-login");
    if (!cleared || (await pageLooksChallenged(loginPage))) {
      const ss = await loginPage.screenshot({ encoding: "base64" });
      return { success: false, error: "Cloudflare no dejó pasar después del login", screenshot: ss as string };
    }
  }

  if (isLoginUrl(loginPage.url())) {
    const state = await loginPage
      .evaluate(() => {
        const texts = Array.from(
          document.querySelectorAll(
            '#input-error, #kc-error-message, .kc-feedback-text, [class*="error"], [class*="alert"], [role="alert"]',
          ),
        )
          .map((el) => (el as HTMLElement).innerText?.trim() ?? "")
          .filter((text) => text.length > 0);
        const turnstile = document.querySelector(
          'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile',
        );
        const token = document.querySelector('input[name="cf-turnstile-response"]') as HTMLInputElement | null;
        const username = document.querySelector("#username") as HTMLInputElement | null;
        return {
          errorTexts: Array.from(new Set(texts)).slice(0, 3),
          turnstile: !!turnstile,
          turnstileToken: token ? token.value.length > 0 : null,
          usernameFilled: username ? username.value.length > 0 : null,
          loginFormVisible: !!document.querySelector("#kc-form-login, #username"),
        };
      })
      .catch(() => null);
    if (state) debugLog.push(describeBiceLoginStall(state));
    const ss = await loginPage.screenshot({ encoding: "base64" });
    return {
      success: false,
      error: biceLoginStallError(state?.errorTexts ?? []),
      screenshot: ss as string,
      activePage: loginPage,
    };
  }

  debugLog.push("8. Login OK!");
  return { success: true, activePage: loginPage };
}

async function dismissAdPopup(page: Page, debugLog: string[]): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const btn = await page.$("button.evg-btn-dismissal");
    if (btn) { await btn.click(); debugLog.push("  Ad popup dismissed"); await delay(1000); return; }
    await delay(2000);
  }
}

async function extractCurrentMonthMovements(page: Page): Promise<BankMovement[]> {
  const raw = await page.evaluate(() => {
    const rows = document.querySelectorAll("div.transaction-table__container table tbody tr");
    const results: Array<{ date: string; category: string; description: string; amount: string }> = [];
    for (const row of rows) {
      const cells = row.querySelectorAll("td");
      if (cells.length < 4) continue;
      results.push({
        date: (cells[0] as HTMLElement).innerText?.trim() || "",
        category: (cells[1] as HTMLElement).innerText?.trim().toLowerCase() || "",
        description: (cells[2] as HTMLElement).innerText?.trim() || "",
        amount: (cells[3] as HTMLElement).innerText?.trim() || "",
      });
    }
    return results;
  });

  return raw.map(r => {
    const amountVal = parseChileanAmount(r.amount);
    if (amountVal === 0) return null;
    const amount = r.category.includes("cargo") ? -amountVal : amountVal;
    return { date: normalizeDate(r.date), description: r.description, amount, balance: 0, source: MOVEMENT_SOURCE.account };
  }).filter(Boolean) as BankMovement[];
}

async function extractHistoricalMovements(page: Page, debugLog: string[]): Promise<BankMovement[]> {
  const raw = await page.evaluate(() => {
    const table = document.querySelector('table[aria-describedby="Tabla resumen de cartolas"]')
      || document.querySelector("lib-credits-and-charges table")
      || document.querySelector("ds-table table");
    if (!table) return { rows: [] as Array<{ date: string; category: string; description: string; amount: string }>, found: false };

    const rows = table.querySelectorAll("tbody tr");
    const results: Array<{ date: string; category: string; description: string; amount: string }> = [];
    for (const row of rows) {
      const cells = row.querySelectorAll("td");
      if (cells.length < 5) continue;
      results.push({
        date: (cells[0] as HTMLElement).innerText?.trim() || "",
        category: (cells[1] as HTMLElement).innerText?.trim().toLowerCase() || "",
        description: (cells[3] as HTMLElement).innerText?.trim() || "",
        amount: (cells[4] as HTMLElement).innerText?.trim() || "",
      });
    }
    return { rows: results, found: true };
  });

  if (!raw.found) { debugLog.push("  Historical table not found"); return []; }

  return raw.rows.map(r => {
    const amountVal = parseChileanAmount(r.amount);
    if (amountVal === 0) return null;
    const amount = r.category.includes("cargo") ? -amountVal : amountVal;
    return { date: normalizeDate(r.date), description: r.description, amount, balance: 0, source: MOVEMENT_SOURCE.account };
  }).filter(Boolean) as BankMovement[];
}

async function bicePaginate(page: Page, extractFn: (page: Page) => Promise<BankMovement[]>): Promise<BankMovement[]> {
  const all: BankMovement[] = [];
  for (let i = 0; i < 50; i++) {
    all.push(...await extractFn(page));
    const isDisabled = await page.evaluate(() => {
      const buttons = document.querySelectorAll("button");
      for (const btn of buttons) {
        const span = btn.querySelector("span");
        if (span?.textContent?.trim() === "Siguiente") return btn.classList.contains("is-disabled");
      }
      return true;
    });
    if (isDisabled) break;
    await page.evaluate(() => {
      const buttons = document.querySelectorAll("button");
      for (const btn of buttons) {
        const span = btn.querySelector("span");
        if (span?.textContent?.trim() === "Siguiente") { btn.click(); return; }
      }
    });
    await delay(3000);
  }
  return all;
}

async function selectPeriod(page: Page, periodIndex: number, debugLog: string[]): Promise<boolean> {
  await page.evaluate(() => {
    const selector = document.querySelector("ds-dropdown div.ds-selector");
    if (selector) (selector as HTMLElement).click();
  });
  await delay(1000);

  const periodLabel = await page.evaluate((idx: number) => {
    const items = document.querySelectorAll("ul.options.single li.li-single");
    if (idx >= items.length) return null;
    const span = items[idx].querySelector("span.label.header-ellipsis");
    const label = span?.textContent?.trim() || "";
    (items[idx] as HTMLElement).click();
    return label;
  }, periodIndex);

  if (!periodLabel) { debugLog.push(`  Period index ${periodIndex} not available`); return false; }
  debugLog.push(`  Selected period: ${periodLabel}`);

  await page.evaluate(() => {
    const container = document.querySelector("div.button-search");
    const btn = container?.querySelector("button");
    if (btn) btn.click();
  });
  await delay(7000);
  return true;
}

// ─── Credit card helpers ──────────────────────────────────────────

async function navigateToTcMovements(page: Page, debugLog: string[]): Promise<boolean> {
  debugLog.push("TC: Navigating to credit card movements...");

  // Try direct URL navigation with retries
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      debugLog.push(`TC: Direct URL attempt ${attempt}...`);
      await page.goto("https://portalpersonas.bice.cl/movimientos-tc", {
        waitUntil: "networkidle2",
        timeout: 20000,
      });

      // Wait for data to actually render (not just skeleton)
      try {
        await page.waitForSelector("app-progression-chart h4.chart-title, span.transaction-amount", {
          timeout: 15000,
        });
      } catch {
        // Data didn't load in time, retry
        debugLog.push(`TC: Data didn't render after 15s`);
        if (attempt < 3) { await delay(2000); continue; }
      }
      await delay(2000);

      // Check if the page loaded with TC content
      const pageText = await page.evaluate(() => {
        const body = document.body.innerText || "";
        return {
          hasCard: /Visa|Mastercard|Amex|Tarjeta de Crédito/i.test(body),
          hasCupo: /cupo|disponible|utilizado/i.test(body),
          hasMovements: /movimientos|Fecha.*Monto/i.test(body),
        };
      });

      if (pageText.hasCard || pageText.hasCupo || pageText.hasMovements) {
        debugLog.push(`TC: Direct URL navigation OK (card=${pageText.hasCard}, cupo=${pageText.hasCupo}, mov=${pageText.hasMovements})`);
        return true;
      }
      debugLog.push(`TC: Page loaded but no TC content detected yet`);
    } catch (e) {
      debugLog.push(`TC: Direct URL attempt ${attempt} failed: ${(e as Error).message}`);
    }
    await delay(2000);
  }

  // Fallback: click through sidebar menus
  debugLog.push("TC: Trying sidebar menu navigation...");
  const clickByText = async (text: string, exact = true): Promise<boolean> => {
    return await page.evaluate(
      ([searchText, isExact]) => {
        const items = document.querySelectorAll("div, span, a, li, button");
        for (const item of items) {
          const el = item as HTMLElement;
          const directText = Array.from(el.childNodes)
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.textContent?.trim())
            .join("")
            .trim();
          const fullText = el.innerText?.trim() || "";
          const text = isExact ? directText : fullText;
          if (isExact ? text === searchText : text.includes(searchText)) {
            el.click();
            return true;
          }
        }
        return false;
      },
      [text, exact] as [string, boolean],
    );
  };

  // Navigate to home first
  try {
    await page.goto("https://portalpersonas.bice.cl/home", {
      waitUntil: "networkidle2",
      timeout: 15000,
    });
    await delay(3000);
  } catch { /* ignore */ }

  // Click "Tarjetas de Crédito" sidebar item
  if (!(await clickByText("Tarjetas de Crédito"))) {
    debugLog.push("TC: 'Tarjetas de Crédito' not found in sidebar");
    return false;
  }
  await delay(2000);

  // Click "Consultas" submenu
  if (!(await clickByText("Consultas"))) {
    debugLog.push("TC: 'Consultas' not found in submenu");
    return false;
  }
  await delay(1000);

  // Click "Saldos y movimientos de Tarjeta de Crédito"
  if (!(await clickByText("Saldos y movimientos", false))) {
    debugLog.push("TC: 'Saldos y movimientos' link not found");
    return false;
  }
  await delay(5000);

  debugLog.push("TC: Menu navigation OK");
  return true;
}

async function extractCreditCardInfo(page: Page, debugLog: string[]): Promise<{ balance?: CreditCardBalance; movements: BankMovement[] }> {
  const data = await page.evaluate(() => {
    const result: {
      label?: string;
      nationalUsed?: number;
      nationalAvailable?: number;
      nationalTotal?: number;
      internationalUsed?: number;
      internationalAvailable?: number;
      internationalTotal?: number;
      billingPeriod?: string;
      nextBillingDate?: string;
    } = {};

    // Card label — use specific selectors: p.subheading.semibold + p.format-number
    const brandEl = document.querySelector("p.subheading.semibold");
    const numberEl = document.querySelector("p.format-number");
    if (brandEl && numberEl) {
      const brand = brandEl.textContent?.trim() || "";
      const last4 = numberEl.textContent?.trim() || "";
      result.label = `${brand}${last4}`;
    } else {
      // Fallback: look for Visa/Mastercard + 4 digits in a single element
      const allP = document.querySelectorAll("p");
      for (const p of allP) {
        const t = (p as HTMLElement).innerText?.trim() || "";
        if (/^(Visa|Mastercard|Amex)/i.test(t) && /\d{4}/.test(t) && t.length < 50) {
          result.label = t;
          break;
        }
      }
    }

    // Cupo info — extract from app-progression-chart elements (Nacional/Internacional)
    const parseAmount = (text: string): number | undefined => {
      const clean = text.replace(/[^0-9,.-]/g, "").replace(/\./g, "").replace(",", ".");
      const num = parseFloat(clean);
      return isNaN(num) ? undefined : Math.round(num);
    };

    const charts = document.querySelectorAll("app-progression-chart");
    for (const chart of charts) {
      const title = chart.querySelector("h4.chart-title")?.textContent?.trim() || "";
      const allText = (chart as HTMLElement).innerText || "";

      // Extract "Cupo Total: $X" directly
      const totalMatch = allText.match(/Cupo Total:\s*(?:\$|US\$)?([\d.,]+)/i);
      // The layout is: "$10.122.582  Cupo utilizado $0  Cupo disponible"
      // We need the amount AFTER "Cupo utilizado" and "Cupo disponible"
      const usedMatch = allText.match(/Cupo utilizado\s*(?:\$|US\$)?\s*([\d.,]+)/i);
      const availMatch = allText.match(/Cupo disponible\s*(?:\$|US\$)?\s*([\d.,]+)/i);

      if (title === "Nacional") {
        if (usedMatch) result.nationalUsed = parseAmount(usedMatch[1]);
        if (availMatch) result.nationalAvailable = parseAmount(availMatch[1]);
        if (totalMatch) result.nationalTotal = parseAmount(totalMatch[1]);
      } else if (title === "Internacional") {
        if (usedMatch) result.internationalUsed = parseAmount(usedMatch[1]);
        if (availMatch) result.internationalAvailable = parseAmount(availMatch[1]);
        if (totalMatch) result.internationalTotal = parseAmount(totalMatch[1]);
      }
    }

    // Billing dates — from card-billing-info-container
    const allText = document.body.innerText || "";
    const billingMatch = allText.match(/Facturación:\s*(\d{1,2}\s+\w+\s+\d{4})/i);
    const dueMatch = allText.match(/Vencimiento:\s*(\d{1,2}\s+\w+\s+\d{4})/i);
    if (billingMatch) result.billingPeriod = billingMatch[1];
    if (dueMatch) result.nextBillingDate = dueMatch[1];

    return result;
  });

  const ccBalance: CreditCardBalance = {
    label: data.label || "Tarjeta de Crédito BICE",
  };

  if (data.nationalUsed !== undefined || data.nationalAvailable !== undefined || data.nationalTotal !== undefined) {
    ccBalance.national = {
      used: data.nationalUsed || 0,
      available: data.nationalAvailable || 0,
      total: data.nationalTotal || 0,
    };
  }

  if (data.internationalUsed !== undefined || data.internationalAvailable !== undefined || data.internationalTotal !== undefined) {
    ccBalance.international = {
      used: data.internationalUsed || 0,
      available: data.internationalAvailable || 0,
      total: data.internationalTotal || 0,
      currency: "USD",
    };
  }

  if (data.billingPeriod) ccBalance.billingPeriod = data.billingPeriod;
  if (data.nextBillingDate) ccBalance.nextBillingDate = data.nextBillingDate;

  debugLog.push(`TC: Card=${ccBalance.label}, Nacional used=${ccBalance.national?.used}, Intl used=${ccBalance.international?.used}`);

  return { balance: ccBalance, movements: [] };
}

function parseTcAmount(text: string, currency: "CLP" | "USD"): number {
  if (currency === "CLP") return Math.abs(parseChileanAmount(text));
  const negative = /-|−/.test(text);
  const clean = text.replace(/[^0-9.,]/g, "");
  const normalized = clean.includes(",") ? clean.replace(/\./g, "").replace(",", ".") : clean;
  const value = Math.abs(parseFloat(normalized));
  if (!Number.isFinite(value)) return 0;
  return negative ? -value : value;
}

async function extractTcMovementsFromPage(
  page: Page,
  source: MovementSource,
  currency: "CLP" | "USD" = "CLP",
): Promise<BankMovement[]> {
  const raw = await page.evaluate(() => {
    const results: Array<{ date: string; description: string; amount: string; installments: string }> = [];

    // Light DOM plus open shadow roots. Angular usually emulates encapsulation,
    // but a stuck list has also shown up only inside a shadow host.
    const rows: Element[] = [];
    const visit = (root: ParentNode) => {
      root.querySelectorAll("app-transaction-row").forEach((el) => rows.push(el));
      root.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) visit(el.shadowRoot);
      });
    };
    visit(document);

    for (const row of rows) {
      // Date: div.date
      const dateEl = row.querySelector("div.date");
      const date = dateEl?.textContent?.trim() || "";
      if (!/^\d{1,2}\s/.test(date)) continue;

      // Description: div.transaction-detail
      const descEl = row.querySelector("div.transaction-detail, div.transaction-detail.transaction-state");
      const description = descEl?.textContent?.trim() || "";

      // Installments: div.transaction-installments
      const instEl = row.querySelector("div.transaction-installments");
      const installments = instEl?.textContent?.trim() || "";

      // Amount: span.transaction-amount
      const amtEl = row.querySelector("span.transaction-amount");
      const amount = amtEl?.textContent?.trim() || "";

      if (date && description && amount) {
        results.push({ date, description, amount, installments });
      }
    }

    return results;
  });

  return raw
    .map((r) => {
      const amountVal = Math.abs(parseTcAmount(r.amount, currency));
      if (amountVal === 0) return null;
      // TC movements are always expenses (negative)
      // Exception: abonos/payments which are credits
      const descLower = r.description.toLowerCase();
      const isCredit =
        descLower.includes("abono") ||
        /\bpago\b/.test(descLower) ||
        descLower.includes("nota de credito") ||
        descLower.includes("nota de crédito") ||
        descLower.includes("reverso") ||
        descLower.includes("anulacion") ||
        descLower.includes("anulación");
      const amount = isCredit ? amountVal : -amountVal;

      return {
        date: normalizeDate(r.date),
        description: r.description,
        amount,
        balance: 0,
        source,
        currency: currency === "USD" ? "USD" : undefined,
        installments: r.installments && r.installments !== "1 de 1" ? r.installments : undefined,
      } as BankMovement;
    })
    .filter(Boolean) as BankMovement[];
}

async function clickTcTab(page: Page, tabText: string): Promise<boolean> {
  const clicked = await page.evaluate((text) => {
    const items = document.querySelectorAll("div, button, span");
    for (const item of items) {
      const el = item as HTMLElement;
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE || (n as HTMLElement).children?.length === 0)
        .map((n) => n.textContent?.trim())
        .filter(Boolean)
        .join(" ")
        .trim();
      if (directText.includes(text)) {
        el.click();
        return true;
      }
    }
    return false;
  }, tabText);

  if (clicked) await delay(3000);
  return clicked;
}

/** Tag names inside the movement list, so an empty extract still says what rendered. */
async function describeTcList(page: Page): Promise<string> {
  return page.evaluate(() => {
    const list = document.querySelector("lib-transactions-container");
    if (!list) return "no-list";
    const tags = new Set<string>();
    list.querySelectorAll("*").forEach((el) => {
      const name = el.tagName.toLowerCase();
      if (name.includes("transaction") || name.includes("row") || name.startsWith("app-") || name.startsWith("lib-")) {
        tags.add(name);
      }
    });
    const empty = list.querySelector(".transactions-empty-state") ? "empty" : "has-content";
    return `${empty} tags=${[...tags].slice(0, 12).join(",") || "none"}`;
  });
}

/** Unique billed-period labels. Nested buttons repeat the same text twice. */
async function billedPeriodLabels(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.querySelector("app-credit-card-transactions") ?? document.body;
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const btn of root.querySelectorAll("button, [role='tab'], li")) {
      const text = ((btn as HTMLElement).innerText || "").trim().replace(/\s+/g, " ");
      if (text.length === 0 || text.length > 80) continue;
      if (/movimientos|en cuotas|nacional|internacional/i.test(text)) continue;
      if (!/periodo de facturaci[oó]n|\d{1,2}\s+[A-Za-zÁÉÍÓÚáéíóú]{3,}\.?\s+\d{4}/i.test(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      labels.push(text);
    }
    return labels;
  });
}

async function clickBilledPeriodLabel(page: Page, label: string): Promise<boolean> {
  const clicked = await page.evaluate((wanted) => {
    const root = document.querySelector("app-credit-card-transactions") ?? document.body;
    for (const btn of root.querySelectorAll("button, [role='tab'], li")) {
      const text = ((btn as HTMLElement).innerText || "").trim().replace(/\s+/g, " ");
      if (text !== wanted) continue;
      (btn as HTMLElement).click();
      return true;
    }
    return false;
  }, label);
  if (clicked) await delay(1500);
  return clicked;
}

async function inspectTcRowState(page: Page): Promise<{
  rowCount: number;
  skeletonVisible: boolean;
  settledEmpty: boolean;
}> {
  return page.evaluate(() => {
    let rowCount = 0;
    const visit = (root: ParentNode) => {
      rowCount += root.querySelectorAll("app-transaction-row").length;
      root.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) visit(el.shadowRoot);
      });
    };
    visit(document);
    const list = document.querySelector("lib-transactions-container");
    const settledEmpty = !!list?.querySelector(".transactions-empty-state");
    // The portal menu keeps `menu-skeleton` / `container-skeleton` after the
    // list has rendered. Only the transaction list's own placeholder counts.
    const skeletonVisible =
      rowCount === 0 &&
      !settledEmpty &&
      !!list?.querySelector(".transaction-skeleton, [class*='transaction-skeleton']");
    return { rowCount, skeletonVisible, settledEmpty };
  }).catch(() => ({ rowCount: 0, skeletonVisible: false, settledEmpty: false }));
}

async function clickSegment(page: Page, label: string): Promise<boolean> {
  const clicked = await page.evaluate((text) => {
    const root = document.querySelector("app-segmented-control");
    if (!root) return false;
    for (const span of root.querySelectorAll("span")) {
      if ((span.textContent || "").trim() === text) {
        (span as HTMLElement).click();
        return true;
      }
    }
    return false;
  }, label);
  if (clicked) await delay(1500);
  return clicked;
}

/** Scroll the movement list into view so a below-the-fold list can start loading. */
async function scrollTcMovementList(page: Page, debugLog: string[]): Promise<void> {
  const scrolled = await page.evaluate(() => {
    const target = document.querySelector(
      "lib-transactions-container, app-transaction-row, .transaction-skeleton",
    );
    if (target) {
      target.scrollIntoView({ block: "center" });
      return "list";
    }
    window.scrollTo(0, document.body.scrollHeight);
    return "bottom";
  }).catch(() => "");
  if (scrolled) debugLog.push(`TC: Scrolled movement list into view (${scrolled})`);
}

/**
 * Wait until transaction rows appear or the bank shows its empty state.
 * `allowReload` is only for the first unbilled view: a reload of
 * movimientos-tc drops the facturados tab.
 */
async function waitForTcTransactionRows(
  page: Page,
  debugLog: string[],
  opts: { allowReload?: boolean } = {},
): Promise<"rows" | "empty" | "timeout"> {
  const allowReload = opts.allowReload !== false;
  debugLog.push("TC: Waiting for transaction data to load...");
  await scrollTcMovementList(page, debugLog);

  for (let attempt = 1; attempt <= BICE_TC_ROW_ATTEMPTS; attempt++) {
    try {
      await page.waitForSelector("app-transaction-row, lib-transactions-container .transactions-empty-state", {
        timeout: BICE_TC_ROW_TIMEOUT_MS,
      });
    } catch {
      /* fall through to state check, including open shadow roots */
    }

    const state = await inspectTcRowState(page);
    const action = nextTcRowWaitAction({
      attempt,
      maxAttempts: BICE_TC_ROW_ATTEMPTS,
      rowsFound: state.rowCount > 0,
      skeletonVisible: state.skeletonVisible,
      settledEmpty: state.settledEmpty,
    });

    if (action === "done") {
      debugLog.push(`TC: Transaction rows appeared (attempt ${attempt}, count=${state.rowCount})`);
      return "rows";
    }
    if (action === "empty") {
      debugLog.push("TC: list settled empty (no movements in this period)");
      return "empty";
    }

    debugLog.push(
      `TC: rows not ready (attempt ${attempt}/${BICE_TC_ROW_ATTEMPTS}, skeleton=${state.skeletonVisible}) → ${action}`,
    );

    if (action === "give-up") break;

    if (action === "wait-more" || !allowReload) {
      await delay(4000);
      continue;
    }

    await scrollTcMovementList(page, debugLog);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(async () => {
      await page.goto("https://portalpersonas.bice.cl/movimientos-tc", {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      }).catch(() => {});
    });
    await delay(2000);
  }

  debugLog.push(`TC: Transaction rows did not appear after ${BICE_TC_ROW_ATTEMPTS} attempts`);
  return "timeout";
}

async function collectTcRows(
  page: Page,
  debugLog: string[],
  source: MovementSource,
  currency: "CLP" | "USD",
  allowReload: boolean,
): Promise<BankMovement[]> {
  const status = await waitForTcTransactionRows(page, debugLog, { allowReload });
  if (status !== "rows") return [];
  return extractTcMovementsFromPage(page, source, currency);
}

// ─── Main scrape function ────────────────────────────────────────

async function scrapeBice(session: BrowserSession, options: ScraperOptions): Promise<ScrapeResult> {
  const { rut, password, saveScreenshots: doScreenshots } = options;
  const { onProgress } = options;
  const { page, debugLog, screenshot: doSave } = session;
  const bank = "bice";
  const progress = onProgress || (() => {});

  progress("Abriendo sitio del banco...");
  const loginResult = await login(page, rut, password, debugLog, doSave);
  if (!loginResult.success) {
    const failPage = loginResult.activePage || page;
    await saveFailureArtifacts(failPage, { bank, label: "login", debugLog });
    return { success: false, bank, accounts: [], error: loginResult.error, screenshot: loginResult.screenshot, debug: debugLog.join("\n") };
  }

  progress("Sesión iniciada correctamente");
  const activePage = loginResult.activePage || page;
  await dismissAdPopup(activePage, debugLog);
  await closePopups(activePage);

  // Balance
  const balance = await activePage.evaluate(() => {
    const el = document.querySelector("h2.cabeceraCard2");
    if (!el) return undefined;
    const text = (el as HTMLElement).innerText?.trim();
    if (!text) return undefined;
    const val = parseInt(text.replace(/[^0-9]/g, ""), 10);
    return isNaN(val) ? undefined : val;
  });
  debugLog.push(`  Balance: ${balance !== undefined ? `$${balance.toLocaleString("es-CL")}` : "not found"}`);

  // Navigate to movements
  progress("Navegando a movimientos...");
  debugLog.push("9. Navigating to movements...");
  let link = await activePage.$("a.ultimosMov");
  if (!link) {
    try {
      await activePage.waitForSelector("a.ultimosMov", { timeout: 15000 });
      link = await activePage.$("a.ultimosMov");
    } catch { /* portal still settling */ }
  }
  if (!link) {
    await saveFailureArtifacts(activePage, { bank, label: "account-nav", debugLog });
    const ss = await activePage.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error: "No se pudo navegar a movimientos", screenshot: ss as string, debug: debugLog.join("\n") };
  }
  await link.click();
  try { await activePage.waitForSelector("div.transaction-table__container", { timeout: 15000 }); } catch { /* timeout */ }
  await delay(2000);
  await doSave(activePage, "05-movements-page");

  // Current month
  progress("Extrayendo movimientos del mes actual...");
  const movements = await bicePaginate(activePage, extractCurrentMonthMovements);
  debugLog.push(`10. Current month: ${movements.length} movements`);
  progress(`Mes actual: ${movements.length} movimientos`);

  // Historical periods
  const months = Math.min(Math.max(parseInt(process.env.BICE_MONTHS || "0", 10) || 0, 0), 16);
  if (months > 0) {
    debugLog.push(`11. Fetching ${months} historical period(s)...`);
    progress(`Extrayendo ${months} periodo(s) histórico(s)...`);
    const clicked = await activePage.evaluate(() => {
      const links = document.querySelectorAll("div.transactions-summary__link");
      for (const link of links) {
        if ((link as HTMLElement).innerText?.includes("Revisar periodos anteriores")) { (link as HTMLElement).click(); return true; }
      }
      return false;
    });

    if (clicked) {
      try { await activePage.waitForSelector('ds-dropdown[toplabel="Elige un periodo"]', { timeout: 10000 }); } catch { /* timeout */ }
      await delay(2000);

      const firstMovements = await bicePaginate(activePage, (p) => extractHistoricalMovements(p, debugLog));
      debugLog.push(`  Period 1: ${firstMovements.length} movements`);
      movements.push(...firstMovements);

      for (let i = 1; i < months; i++) {
        if (!(await selectPeriod(activePage, i, debugLog))) break;
        const hist = await bicePaginate(activePage, (p) => extractHistoricalMovements(p, debugLog));
        debugLog.push(`  Period ${i + 1}: ${hist.length} movements`);
        movements.push(...hist);
      }
    }
  }

  const deduplicated = deduplicateMovements(movements);
  debugLog.push(`  Total: ${deduplicated.length} unique movements`);
  progress(`Listo — ${deduplicated.length} movimientos totales`);

  // ── Credit card movements ─────────────────────────────────────
  let creditCards: CreditCardBalance[] | undefined;
  debugLog.push("TC: Starting credit card extraction...");
  progress("Extrayendo movimientos de tarjeta de crédito...");

  const accountCountBeforeTc = movements.length;
  const tcNav = await navigateToTcMovements(activePage, debugLog);
  if (tcNav) {
    if (await clickTcTab(activePage, "no facturados")) debugLog.push("TC: Clicked unbilled tab");
    const unbilledWait = await waitForTcTransactionRows(activePage, debugLog, { allowReload: true });
    if (unbilledWait === "timeout") {
      await saveFailureArtifacts(activePage, { bank, label: "tc-rows-timeout", debugLog });
    }
    await delay(800);
    await doSave(activePage, "06-tc-page");

    // Extract credit card balance info (cupos can render without rows)
    const ccInfo = await extractCreditCardInfo(activePage, debugLog);
    if (ccInfo.balance) {
      creditCards = [ccInfo.balance];
    }

    const unbilled = unbilledWait === "rows"
      ? await extractTcMovementsFromPage(activePage, MOVEMENT_SOURCE.credit_card_unbilled, "CLP")
      : [];
    debugLog.push(`TC: Unbilled nacional: ${unbilled.length}`);
    movements.push(...unbilled);

    if (await clickSegment(activePage, "Internacional")) {
      debugLog.push("TC: Switched to Internacional (unbilled)");
      const intl = await collectTcRows(
        activePage,
        debugLog,
        MOVEMENT_SOURCE.credit_card_unbilled,
        "USD",
        false,
      );
      debugLog.push(`TC: Unbilled internacional: ${intl.length}`);
      movements.push(...intl);
    }

    // The open period is often empty. Previous statements are under facturados.
    const configuredMonths = parseInt(process.env.BICE_MONTHS || "0", 10) || 0;
    const billedPeriods = billedPeriodsToRead(configuredMonths);
    debugLog.push(`TC: Fetching ${billedPeriods} billed period(s)...`);
    progress(`Extrayendo ${billedPeriods} periodo(s) facturado(s) de TC...`);

    if (await clickTcTab(activePage, "Movimientos facturados")) {
      await doSave(activePage, "06b-tc-billed");
      // The tab opens on the latest statement. The "Periodo de facturación"
      // buttons are older ranges; reading those first hides the current one.
      const labels = await billedPeriodLabels(activePage);
      debugLog.push(`TC: older periods (${labels.length}): ${labels.join(" | ") || "(none)"}`);
      const views = ["latest", ...labels.slice(0, Math.max(0, billedPeriods - 1))];
      for (const view of views) {
        if (view !== "latest") {
          if (!(await clickTcTab(activePage, "Movimientos facturados"))) break;
          if (!(await clickBilledPeriodLabel(activePage, view))) {
            debugLog.push(`TC: could not open period ${view}`);
            continue;
          }
        }
        debugLog.push(`TC: Billed ${view} nacional`);
        if (await clickSegment(activePage, "Nacional")) {
          /* segment is already nacional on a fresh tab */
        }
        const billed = await collectTcRows(
          activePage,
          debugLog,
          MOVEMENT_SOURCE.credit_card_billed,
          "CLP",
          false,
        );
        debugLog.push(`TC: Billed ${view} nacional: ${billed.length}`);
        if (billed.length === 0) debugLog.push(`TC: list hint ${await describeTcList(activePage)}`);
        movements.push(...billed);

        if (await clickSegment(activePage, "Internacional")) {
          const billedIntl = await collectTcRows(
            activePage,
            debugLog,
            MOVEMENT_SOURCE.credit_card_billed,
            "USD",
            false,
          );
          debugLog.push(`TC: Billed ${view} internacional: ${billedIntl.length}`);
          if (billedIntl.length === 0) debugLog.push(`TC: list hint ${await describeTcList(activePage)}`);
          movements.push(...billedIntl);
        }
      }
    } else {
      debugLog.push("TC: Facturados tab not found");
    }
  } else {
    debugLog.push("TC: Could not navigate to credit card section");
    await saveFailureArtifacts(activePage, { bank, label: "tc-nav", debugLog });
  }

  const finalMovements = deduplicateMovements(movements);
  const tcAdded = Math.max(0, finalMovements.length - accountCountBeforeTc);
  debugLog.push(`  Final total: ${finalMovements.length} movements (${deduplicated.length} account + ${tcAdded} TC)`);
  progress(`Listo — ${finalMovements.length} movimientos totales`);

  if (isEmptyBiceScrape({ accountMovements: deduplicated.length, tcMovements: tcAdded })) {
    debugLog.push("  Fail-closed: login OK but 0 movements from account and TC");
    await saveFailureArtifacts(activePage, { bank, label: "empty-scrape", debugLog });
    const ss = await activePage.screenshot({ encoding: "base64", fullPage: true }).catch(() => undefined);
    return {
      success: false,
      bank,
      accounts: [],
      error: BICE_EMPTY_SCRAPE_ERROR,
      screenshot: ss as string | undefined,
      debug: debugLog.join("\n"),
    };
  }

  await doSave(activePage, "07-final");
  const ss = doScreenshots ? (await activePage.screenshot({ encoding: "base64", fullPage: true })) as string : undefined;

  return { success: true, bank, accounts: [{ balance: balance || undefined, movements: finalMovements }], creditCards: creditCards, screenshot: ss, debug: debugLog.join("\n") };
}

// ─── Export ──────────────────────────────────────────────────────

const bice: BankScraper = {
  id: "bice",
  name: "Banco BICE",
  url: BANK_URL,
  scrape: (options) => runScraper("bice", options, {}, scrapeBice),
};

export default bice;
